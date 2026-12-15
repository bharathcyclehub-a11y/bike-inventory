"""Pure-Python PostgreSQL database layer (pg8000) for the standalone scraper."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import secrets
import string
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

from dotenv import load_dotenv
import pg8000.native

from extractors import CatalogCandidate, infer_category_spec_type


def _cuid() -> str:
    alphabet = string.ascii_lowercase + string.digits
    return "scr_" + "".join(secrets.choice(alphabet) for _ in range(20))


def get_connection() -> pg8000.native.Connection:
    root = Path(__file__).resolve().parent.parent
    load_dotenv(root / ".env")
    db_url = os.environ.get("DATABASE_URL")
    if not db_url:
        raise RuntimeError("DATABASE_URL not found in environment or .env")
    parsed = urlparse(db_url)
    return pg8000.native.Connection(
        user=parsed.username or "postgres",
        password=parsed.password or "",
        host=parsed.hostname or "127.0.0.1",
        port=int(parsed.port or 5432),
        database=(parsed.path or "/postgres").lstrip("/"),
    )


def fetch_target_products(
    conn: pg8000.native.Connection,
    mode: str = "ALL",
    brand_filter: Optional[str] = None,
    product_id: Optional[str] = None,
    limit: Optional[int] = None,
) -> List[dict]:
    where = ["p.status = 'ACTIVE'"]
    params: Dict[str, Any] = {}

    if product_id:
        where.append("p.id = :product_id")
        params["product_id"] = product_id
    if brand_filter:
        where.append("LOWER(b.name) = LOWER(:brand_filter)")
        params["brand_filter"] = brand_filter

    if mode == "MISSING":
        where.append("(cp.id IS NULL OR cp.enrichment_status IN ('IDLE', 'QUEUED'))")
    elif mode == "RETRY_FAILED":
        where.append("cp.enrichment_status = 'FAILED'")

    sql = f"""
        SELECT
            p.id,
            p.sku,
            p.name,
            p.color,
            p.model_number,
            p.part_number,
            p.size_label,
            p."imageUrls",
            b.id AS brand_id,
            b.name AS brand_name,
            c.name AS category_name,
            cp.id AS profile_id,
            cp.enrichment_status,
            cp.manual_overrides,
            cp.specifications,
            cp.compatibility,
            cp.manuals,
            cp.certificates,
            cp.warranty_terms,
            cp.warranty_months,
            cp.component_warranties,
            cp.source_urls
        FROM "Product" p
        JOIN "Brand" b ON b.id = p."brandId"
        JOIN "Category" c ON c.id = p."categoryId"
        LEFT JOIN product_catalog_profiles cp ON cp.product_id = p.id
        WHERE {' AND '.join(where)}
        ORDER BY b.name ASC, p.name ASC
    """
    if limit and limit > 0:
        sql += f" LIMIT {int(limit)}"

    rows = conn.run(sql, **params)
    cols = [
        "id", "sku", "name", "color", "model_number", "part_number", "size_label", "image_urls",
        "brand_id", "brand_name", "category_name", "profile_id", "enrichment_status",
        "manual_overrides", "specifications", "compatibility", "manuals", "certificates",
        "warranty_terms", "warranty_months", "component_warranties", "source_urls",
    ]
    return [dict(zip(cols, row)) for row in rows]


def _as_dict(val: Any) -> dict:
    if isinstance(val, dict):
        return val
    if isinstance(val, str):
        try:
            d = json.loads(val)
            return d if isinstance(d, dict) else {}
        except Exception:
            return {}
    return {}


def _as_list(val: Any) -> list:
    if isinstance(val, list):
        return val
    if isinstance(val, str):
        try:
            l = json.loads(val)
            return l if isinstance(l, list) else []
        except Exception:
            return []
    return []


def apply_high_confidence_match(
    conn: pg8000.native.Connection,
    prod: dict,
    cand: CatalogCandidate,
) -> None:
    now = datetime.now(timezone.utc)
    overrides = _as_dict(prod.get("manual_overrides"))
    spec_type = infer_category_spec_type(prod.get("category_name"))

    existing_specs = _as_dict(prod.get("specifications"))
    merged_specs = existing_specs if overrides.get("specifications") else {**cand.specifications, **existing_specs}

    existing_compat = prod.get("compatibility") or []
    merged_compat = existing_compat if overrides.get("compatibility") else (existing_compat or cand.compatibility)

    existing_manuals = _as_list(prod.get("manuals"))
    merged_manuals = existing_manuals if overrides.get("manuals") else (cand.manuals or existing_manuals)

    existing_certs = _as_list(prod.get("certificates"))
    merged_certs = existing_certs if overrides.get("certificates") else (cand.certificates or existing_certs)

    w_terms = prod.get("warranty_terms") if overrides.get("warrantyTerms") else (cand.warranty_terms or prod.get("warranty_terms"))
    w_months = prod.get("warranty_months") if overrides.get("warrantyMonths") else (cand.warranty_months or prod.get("warranty_months"))
    comp_w = _as_list(prod.get("component_warranties")) if overrides.get("componentWarranties") else (cand.component_warranties or _as_list(prod.get("component_warranties")))

    src_entry = [{
        "label": cand.title[:100] or cand.brand,
        "url": cand.url,
        "domain": cand.url.split("/")[2] if "://" in cand.url else "",
        "fetchedAt": now.isoformat(),
    }]

    conn.run(
        """
        INSERT INTO product_catalog_profiles (
            id, product_id, category_spec_type, specifications, compatibility,
            manuals, certificates, warranty_terms, warranty_months, component_warranties,
            source_urls, verified_at, enrichment_status, last_enriched_at, last_enrich_error,
            created_at, updated_at
        ) VALUES (
            :id, :pid, :spec_type, CAST(:specs AS jsonb), :compat,
            CAST(:manuals AS jsonb), CAST(:certs AS jsonb), :w_terms, :w_months, CAST(:comp_w AS jsonb),
            CAST(:sources AS jsonb), :now, 'VERIFIED', :now, NULL,
            :now, :now
        )
        ON CONFLICT (product_id) DO UPDATE SET
            category_spec_type = COALESCE(product_catalog_profiles.category_spec_type, EXCLUDED.category_spec_type),
            specifications = EXCLUDED.specifications,
            compatibility = EXCLUDED.compatibility,
            manuals = EXCLUDED.manuals,
            certificates = EXCLUDED.certificates,
            warranty_terms = EXCLUDED.warranty_terms,
            warranty_months = EXCLUDED.warranty_months,
            component_warranties = EXCLUDED.component_warranties,
            source_urls = EXCLUDED.source_urls,
            verified_at = EXCLUDED.verified_at,
            enrichment_status = 'VERIFIED',
            last_enriched_at = EXCLUDED.last_enriched_at,
            last_enrich_error = NULL,
            updated_at = EXCLUDED.updated_at
        """,
        id=prod.get("profile_id") or _cuid(),
        pid=prod["id"],
        spec_type=spec_type,
        specs=json.dumps(merged_specs),
        compat=merged_compat,
        manuals=json.dumps(merged_manuals),
        certs=json.dumps(merged_certs),
        w_terms=w_terms,
        w_months=w_months,
        comp_w=json.dumps(comp_w),
        sources=json.dumps(src_entry),
        now=now,
    )

    # Update Product metadata only when currently empty and not manually overridden
    existing_imgs = prod.get("image_urls") or []
    new_imgs = existing_imgs if (overrides.get("imageUrls") or existing_imgs) else cand.images[:8]
    new_model = prod.get("model_number") or cand.model_number
    new_part = prod.get("part_number") or cand.part_number
    new_size = prod.get("size_label") or (cand.sizes[0] if cand.sizes else None)
    new_color = prod.get("color") or (cand.colors[0] if cand.colors else None)

    conn.run(
        """
        UPDATE "Product" SET
            "imageUrls" = :imgs,
            model_number = COALESCE(model_number, :model_no),
            part_number = COALESCE(part_number, :part_no),
            size_label = COALESCE(size_label, :size_lbl),
            color = COALESCE(color, :color_val),
            "updatedAt" = :now
        WHERE id = :pid
        """,
        imgs=new_imgs,
        model_no=new_model,
        part_no=new_part,
        size_lbl=new_size,
        color_val=new_color,
        now=now,
        pid=prod["id"],
    )


def queue_medium_confidence_review(
    conn: pg8000.native.Connection,
    prod: dict,
    cand: CatalogCandidate,
    reason: str,
) -> None:
    now = datetime.now(timezone.utc)
    spec_type = infer_category_spec_type(prod.get("category_name"))
    proposed = {
        "categorySpecType": spec_type,
        "modelNumber": cand.model_number,
        "partNumber": cand.part_number,
        "sizeLabel": cand.sizes[0] if cand.sizes else None,
        "color": cand.colors[0] if cand.colors else None,
        "imageUrls": cand.images[:8],
        "specifications": cand.specifications,
        "compatibility": cand.compatibility,
        "manuals": cand.manuals,
        "certificates": cand.certificates,
        "warrantyTerms": cand.warranty_terms,
        "warrantyMonths": cand.warranty_months,
        "componentWarranties": cand.component_warranties,
    }
    sources = [{
        "label": cand.title[:100] or cand.brand,
        "url": cand.url,
        "domain": cand.url.split("/")[2] if "://" in cand.url else "",
        "fetchedAt": now.isoformat(),
    }]

    conn.run(
        "UPDATE product_enrichment_reviews SET status = 'REJECTED', conflict_notes = 'Superseded by new scraper run' WHERE product_id = :pid AND status = 'PENDING'",
        pid=prod["id"],
    )
    conn.run(
        """
        INSERT INTO product_enrichment_reviews (
            id, product_id, status, match_confidence, proposed_data, source_urls, conflict_notes, created_at
        ) VALUES (
            :id, :pid, 'PENDING', 'MEDIUM', CAST(:proposed AS jsonb), CAST(:sources AS jsonb), :notes, :now
        )
        """,
        id=_cuid(),
        pid=prod["id"],
        proposed=json.dumps(proposed),
        sources=json.dumps(sources),
        notes=reason,
        now=now,
    )
    conn.run(
        """
        INSERT INTO product_catalog_profiles (
            id, product_id, category_spec_type, enrichment_status, last_enriched_at, last_enrich_error, created_at, updated_at
        ) VALUES (
            :id, :pid, :spec_type, 'NEEDS_REVIEW', :now, NULL, :now, :now
        )
        ON CONFLICT (product_id) DO UPDATE SET
            enrichment_status = 'NEEDS_REVIEW',
            last_enriched_at = EXCLUDED.last_enriched_at,
            last_enrich_error = NULL,
            updated_at = EXCLUDED.updated_at
        """,
        id=prod.get("profile_id") or _cuid(),
        pid=prod["id"],
        spec_type=spec_type,
        now=now,
    )


def record_failed_enrichment(
    conn: pg8000.native.Connection,
    prod: dict,
    reason: str,
) -> None:
    now = datetime.now(timezone.utc)
    spec_type = infer_category_spec_type(prod.get("category_name"))
    # Never overwrite an already VERIFIED profile with FAILED
    if prod.get("enrichment_status") == "VERIFIED":
        return
    conn.run(
        """
        INSERT INTO product_catalog_profiles (
            id, product_id, category_spec_type, enrichment_status, last_enriched_at, last_enrich_error, created_at, updated_at
        ) VALUES (
            :id, :pid, :spec_type, 'FAILED', :now, :err, :now, :now
        )
        ON CONFLICT (product_id) DO UPDATE SET
            enrichment_status = CASE
                WHEN product_catalog_profiles.enrichment_status = 'VERIFIED' THEN 'VERIFIED'
                ELSE 'FAILED'
            END,
            last_enriched_at = EXCLUDED.last_enriched_at,
            last_enrich_error = EXCLUDED.last_enrich_error,
            updated_at = EXCLUDED.updated_at
        """,
        id=prod.get("profile_id") or _cuid(),
        pid=prod["id"],
        spec_type=spec_type,
        now=now,
        err=reason[:450],
    )


def create_job(conn: pg8000.native.Connection, mode: str, brand_filter: Optional[str], total_products: int) -> str:
    now = datetime.now(timezone.utc)
    job_id = _cuid()
    conn.run(
        """
        INSERT INTO catalog_scraper_jobs (
            id, status, mode, brand_filter, total_products, pid, started_at, created_at, updated_at
        ) VALUES (
            :id, 'RUNNING', :mode, :bf, :tot, :pid, :now, :now, :now
        )
        """,
        id=job_id,
        mode=mode,
        bf=brand_filter,
        tot=total_products,
        pid=os.getpid(),
        now=now,
    )
    return job_id


def get_job_status(conn: pg8000.native.Connection, job_id: str) -> Optional[str]:
    rows = conn.run("SELECT status FROM catalog_scraper_jobs WHERE id = :id", id=job_id)
    return rows[0][0] if rows else None


def update_job_progress(
    conn: pg8000.native.Connection,
    job_id: str,
    *,
    status: Optional[str] = None,
    total_products: Optional[int] = None,
    processed_count: int = 0,
    verified_count: int = 0,
    review_count: int = 0,
    failed_count: int = 0,
    skipped_count: int = 0,
    cached_hits: int = 0,
    last_product_id: Optional[str] = None,
    current_brand: Optional[str] = None,
    brand_stats: Optional[dict] = None,
    last_error: Optional[str] = None,
) -> None:
    now = datetime.now(timezone.utc)
    sets = [
        "processed_count = :proc",
        "verified_count = :ver",
        "review_count = :rev",
        "failed_count = :fail",
        "skipped_count = :skip",
        "cached_hits = :cache",
        "last_product_id = :lpid",
        "current_brand = :cbrand",
        "updated_at = :now",
    ]
    params: Dict[str, Any] = {
        "id": job_id,
        "proc": processed_count,
        "ver": verified_count,
        "rev": review_count,
        "fail": failed_count,
        "skip": skipped_count,
        "cache": cached_hits,
        "lpid": last_product_id,
        "cbrand": current_brand,
        "now": now,
    }
    if total_products is not None:
        sets.append("total_products = :tot")
        params["tot"] = total_products
    if status:
        sets.append("status = :st")
        params["st"] = status
        if status == "PAUSED":
            sets.append("paused_at = :now")
        elif status == "COMPLETED":
            sets.append("completed_at = :now")
        elif status == "RUNNING":
            sets.append("pid = :pid")
            params["pid"] = os.getpid()
    if brand_stats is not None:
        sets.append("brand_stats = CAST(:bstats AS jsonb)")
        params["bstats"] = json.dumps(brand_stats)
    if last_error is not None:
        sets.append("last_error = :lerr")
        params["lerr"] = last_error[:1000]

    conn.run(f"UPDATE catalog_scraper_jobs SET {', '.join(sets)} WHERE id = :id", **params)
