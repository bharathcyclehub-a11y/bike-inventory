"""Standalone deterministic Product Master web scraping engine.

Zero AI/LLM dependencies. Runs independently via CLI or detached from BCH Ops UI.
"""
import argparse
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
import sys
import traceback
from typing import Dict, List, Optional

SCRAPER_DIR = Path(__file__).resolve().parent
if str(SCRAPER_DIR) not in sys.path:
    sys.path.insert(0, str(SCRAPER_DIR))
SITE_PACKAGES = SCRAPER_DIR / "site-packages"
if SITE_PACKAGES.exists() and str(SITE_PACKAGES) not in sys.path:
    sys.path.insert(0, str(SITE_PACKAGES))

from brands_config import BrandSiteConfig, resolve_brand_config
from db import (
    apply_high_confidence_match,
    create_job,
    fetch_target_products,
    get_connection,
    get_job_status,
    queue_medium_confidence_review,
    record_failed_enrichment,
    update_job_progress,
)
from extractors import CatalogCandidate, discover_brand_catalog
from http_cache import HttpCache
from matcher import match_product_to_catalog


def main() -> int:
    parser = argparse.ArgumentParser(description="BCH Ops Standalone Product Master Scraper")
    parser.add_argument("--job-id", help="Existing CatalogScraperJob ID to run/resume")
    parser.add_argument("--mode", default="ALL", choices=["ALL", "MISSING", "RETRY_FAILED", "BRAND"])
    parser.add_argument("--brand", help="Optional exact brand name filter")
    parser.add_argument("--product-id", help="Optional single product ID")
    parser.add_argument("--limit", type=int, default=0, help="Optional max products to process (0 = all)")
    parser.add_argument("--concurrency", type=int, default=4, help="Parallel brand catalog fetches")
    parser.add_argument("--force", action="store_true", help="Ignore cache TTL and revalidate with ETag")
    args = parser.parse_args()

    conn = get_connection()
    cache = HttpCache(SCRAPER_DIR / ".cache")

    products = fetch_target_products(
        conn,
        mode=args.mode,
        brand_filter=args.brand,
        product_id=args.product_id,
        limit=args.limit or None,
    )

    job_id = args.job_id
    if not job_id:
        job_id = create_job(conn, args.mode, args.brand, len(products))
    else:
        update_job_progress(
            conn,
            job_id,
            status="RUNNING",
            total_products=len(products),
        )

    if not products:
        update_job_progress(
            conn,
            job_id,
            status="COMPLETED",
            total_products=0,
        )
        print(f"Job {job_id}: 0 matching products.")
        return 0

    # Group products by DB brand name
    by_brand: Dict[str, List[dict]] = defaultdict(list)
    for p in products:
        by_brand[p["brand_name"]].append(p)

    # Deduplicate canonical website configs so each official brand site is fetched once
    unique_configs: Dict[str, BrandSiteConfig] = {}
    brand_to_cfg: Dict[str, Optional[BrandSiteConfig]] = {}
    for bname in by_brand:
        cfg = resolve_brand_config(bname)
        brand_to_cfg[bname] = cfg
        if cfg and cfg.canonical_brand not in unique_configs:
            unique_configs[cfg.canonical_brand] = cfg

    # Discover official catalogs concurrently across distinct domains
    catalog_by_canonical: Dict[str, List[CatalogCandidate]] = {}
    discovery_errors: Dict[str, str] = {}

    with ThreadPoolExecutor(max_workers=max(1, min(args.concurrency, 6))) as pool:
        future_map = {
            pool.submit(discover_brand_catalog, cfg, cache, args.force): cname
            for cname, cfg in unique_configs.items()
        }
        for fut in as_completed(future_map):
            cname = future_map[fut]
            try:
                catalog_by_canonical[cname] = fut.result()
            except Exception as exc:
                catalog_by_canonical[cname] = []
                discovery_errors[cname] = str(exc)

    processed = 0
    verified = 0
    review = 0
    failed = 0
    skipped = 0
    cached_hits = 0
    brand_stats: Dict[str, dict] = {}
    last_pid: Optional[str] = None

    try:
        for bname, items in by_brand.items():
            # Check for Pause request between brands
            if get_job_status(conn, job_id) == "PAUSING":
                update_job_progress(
                    conn,
                    job_id,
                    status="PAUSED",
                    processed_count=processed,
                    verified_count=verified,
                    review_count=review,
                    failed_count=failed,
                    skipped_count=skipped,
                    cached_hits=cached_hits,
                    last_product_id=last_pid,
                    current_brand=bname,
                    brand_stats=brand_stats,
                )
                print(f"Job {job_id} paused cleanly at brand {bname}.")
                return 0

            cfg = brand_to_cfg.get(bname)
            b_stat = {
                "total": len(items),
                "verified": 0,
                "review": 0,
                "failed": 0,
                "skipped": 0,
                "site": cfg.base_url if cfg else None,
                "discovered": len(catalog_by_canonical.get(cfg.canonical_brand, [])) if cfg else 0,
            }

            if not cfg:
                reason = f"No official brand website configured for '{bname}'"
                for idx, prod in enumerate(items):
                    if prod.get("enrichment_status") == "VERIFIED":
                        skipped += 1
                        b_stat["skipped"] += 1
                    else:
                        record_failed_enrichment(conn, prod, reason)
                        failed += 1
                        b_stat["failed"] += 1
                    processed += 1
                    last_pid = prod["id"]
                    if processed % 100 == 0:
                        update_job_progress(
                            conn, job_id,
                            processed_count=processed, verified_count=verified,
                            review_count=review, failed_count=failed,
                            skipped_count=skipped, cached_hits=cached_hits,
                            last_product_id=last_pid, current_brand=bname,
                            brand_stats={**brand_stats, bname: b_stat},
                        )
                brand_stats[bname] = b_stat
                continue

            catalog = catalog_by_canonical.get(cfg.canonical_brand, [])
            if any(c.from_cache for c in catalog):
                cached_hits += 1

            for prod in items:
                if processed > 0 and processed % 50 == 0:
                    if get_job_status(conn, job_id) == "PAUSING":
                        brand_stats[bname] = b_stat
                        update_job_progress(
                            conn, job_id, status="PAUSED",
                            processed_count=processed, verified_count=verified,
                            review_count=review, failed_count=failed,
                            skipped_count=skipped, cached_hits=cached_hits,
                            last_product_id=last_pid, current_brand=bname,
                            brand_stats=brand_stats,
                        )
                        return 0

                # Preserve already VERIFIED records in MISSING/RETRY_FAILED unless forced
                if not args.force and args.mode in ("MISSING", "RETRY_FAILED") and prod.get("enrichment_status") == "VERIFIED":
                    skipped += 1
                    b_stat["skipped"] += 1
                    processed += 1
                    last_pid = prod["id"]
                    continue

                if not catalog:
                    err = discovery_errors.get(cfg.canonical_brand) or f"No discoverable public catalog on {cfg.base_url}"
                    record_failed_enrichment(conn, prod, err)
                    failed += 1
                    b_stat["failed"] += 1
                    processed += 1
                    last_pid = prod["id"]
                    continue

                match = match_product_to_catalog(prod, catalog)
                if not match:
                    record_failed_enrichment(conn, prod, f"No exact model/variant match on {cfg.base_url}")
                    failed += 1
                    b_stat["failed"] += 1
                elif match.confidence == "HIGH":
                    apply_high_confidence_match(conn, prod, match.candidate)
                    verified += 1
                    b_stat["verified"] += 1
                else:
                    queue_medium_confidence_review(conn, prod, match.candidate, match.reason)
                    review += 1
                    b_stat["review"] += 1

                processed += 1
                last_pid = prod["id"]

                if processed % 50 == 0:
                    update_job_progress(
                        conn, job_id,
                        processed_count=processed, verified_count=verified,
                        review_count=review, failed_count=failed,
                        skipped_count=skipped, cached_hits=cached_hits,
                        last_product_id=last_pid, current_brand=bname,
                        brand_stats={**brand_stats, bname: b_stat},
                    )

            brand_stats[bname] = b_stat
            update_job_progress(
                conn, job_id,
                processed_count=processed, verified_count=verified,
                review_count=review, failed_count=failed,
                skipped_count=skipped, cached_hits=cached_hits,
                last_product_id=last_pid, current_brand=bname,
                brand_stats=brand_stats,
            )

        update_job_progress(
            conn, job_id,
            status="COMPLETED",
            processed_count=processed, verified_count=verified,
            review_count=review, failed_count=failed,
            skipped_count=skipped, cached_hits=cached_hits,
            last_product_id=last_pid, current_brand=None,
            brand_stats=brand_stats,
        )
        print(
            f"COMPLETED job={job_id} processed={processed} verified={verified} "
            f"review={review} failed={failed} skipped={skipped} cached_hits={cached_hits}"
        )
        return 0
    except Exception as exc:
        update_job_progress(
            conn, job_id,
            status="FAILED",
            processed_count=processed, verified_count=verified,
            review_count=review, failed_count=failed,
            skipped_count=skipped, cached_hits=cached_hits,
            last_product_id=last_pid,
            brand_stats=brand_stats,
            last_error=f"{exc}\n{traceback.format_exc()[-500:]}",
        )
        print(f"FAILED job={job_id}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
