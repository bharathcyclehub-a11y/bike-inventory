"""Deterministic product catalog discovery & field extraction.

Zero AI/LLM calls. Uses Shopify public /products.json, XML sitemaps,
JSON-LD Product schema, OpenGraph, and BeautifulSoup HTML parsing.
"""
from dataclasses import dataclass, field
import json
import re
from typing import Any, Dict, List, Optional
from urllib.parse import urljoin, urlparse

from bs4 import BeautifulSoup

from brands_config import BrandSiteConfig
from http_cache import HttpCache


@dataclass
class CatalogCandidate:
    url: str
    title: str
    brand: str
    model_number: Optional[str] = None
    part_number: Optional[str] = None
    skus: List[str] = field(default_factory=list)
    sizes: List[str] = field(default_factory=list)
    colors: List[str] = field(default_factory=list)
    images: List[str] = field(default_factory=list)
    specifications: Dict[str, str] = field(default_factory=dict)
    compatibility: List[str] = field(default_factory=list)
    manuals: List[Dict[str, str]] = field(default_factory=list)
    certificates: List[Dict[str, str]] = field(default_factory=list)
    warranty_terms: Optional[str] = None
    warranty_months: Optional[int] = None
    component_warranties: List[Dict[str, Any]] = field(default_factory=list)
    raw_handle: Optional[str] = None
    from_cache: bool = False


_CERT_RE = re.compile(r"\b(bis|iso\s*\d+|arai|en\s*\d+|rohs|ce\s*cert|certif|homolog|icat)\b", re.I)
_MANUAL_RE = re.compile(r"\b(manual|user\s*guide|owner|brochure|spec\s*sheet|datasheet|catalog|handbook)\b", re.I)
_WARRANTY_DURATION_RE = re.compile(
    r"(\d{1,2})\s*(year|years|yr|yrs|month|months|mo)\s*(?:limited\s+)?(?:warranty|guarantee)",
    re.I,
)
_COMPONENT_WARRANTY_RE = re.compile(
    r"\b(frame|motor|battery|charger|controller|fork|display|rim|hub|brakes?)\b[^.\n]{0,60}?(\d{1,2})\s*(year|years|yr|yrs|month|months)",
    re.I,
)


def infer_category_spec_type(category_name: Optional[str]) -> str:
    n = (category_name or "").lower()
    if re.search(r"e.?cycle|e.?bike|electric", n):
        return "ECYCLE"
    if "scooter" in n or "tri cycle" in n:
        return "SCOOTER"
    if re.search(r"rc\s*car|remote|mini\s*car|toys", n):
        return "RC_CAR"
    if re.search(r"spare|part|tyre|tube|brake|chain|pedal|saddle", n):
        return "SPARE"
    if re.search(r"accessor|helmet|lock|light|bell|bottle|stand|pump|goggles", n):
        return "ACCESSORY"
    if re.search(r"cycle|mtb|hybrid|road|kids|bmx|26|27\.5|29|24|20|16|14|12|700c|bike", n):
        return "BICYCLE"
    return "OTHER"


def _clean_text(s: Optional[str]) -> str:
    return re.sub(r"\s+", " ", (s or "").strip())


def _extract_warranty_from_text(text: str) -> tuple[Optional[str], Optional[int], List[Dict[str, Any]]]:
    if not text:
        return None, None, []
    months: Optional[int] = None
    terms: Optional[str] = None
    m = _WARRANTY_DURATION_RE.search(text)
    if m:
        val = int(m.group(1))
        unit = m.group(2).lower()
        months = val * 12 if unit.startswith("y") else val
        start = max(0, m.start() - 40)
        end = min(len(text), m.end() + 140)
        terms = _clean_text(text[start:end])

    comp_warranties: List[Dict[str, Any]] = []
    seen_comp = set()
    for cm in _COMPONENT_WARRANTY_RE.finditer(text):
        comp = cm.group(1).strip().title()
        if comp in seen_comp:
            continue
        seen_comp.add(comp)
        val = int(cm.group(2))
        unit = cm.group(3).lower()
        comp_months = val * 12 if unit.startswith("y") else val
        comp_warranties.append({
            "component": comp,
            "months": comp_months,
            "terms": _clean_text(cm.group(0)),
        })
    return terms, months, comp_warranties


def parse_html_details(
    html: str,
    page_url: str,
    specs_out: Dict[str, str],
    images_out: List[str],
    manuals_out: List[Dict[str, str]],
    certs_out: List[Dict[str, str]],
    compat_out: List[str],
) -> tuple[Optional[str], Optional[str], Optional[str], Optional[str], Optional[int], List[Dict[str, Any]]]:
    soup = BeautifulSoup(html, "html.parser")
    title: Optional[str] = None
    model_number: Optional[str] = None
    part_number: Optional[str] = None

    # 1. JSON-LD Product schema
    for script in soup.find_all("script", attrs={"type": re.compile(r"ld\+json", re.I)}):
        raw = script.string or script.get_text() or ""
        if not raw.strip():
            continue
        try:
            data = json.loads(raw)
        except Exception:
            continue
        nodes = data if isinstance(data, list) else (data.get("@graph", [data]) if isinstance(data, dict) else [])
        for node in nodes:
            if not isinstance(node, dict):
                continue
            t = node.get("@type")
            is_product = t == "Product" or (isinstance(t, list) and "Product" in t)
            if not is_product:
                continue
            if not title and isinstance(node.get("name"), str):
                title = _clean_text(node["name"])
            if not model_number and isinstance(node.get("model"), str):
                model_number = _clean_text(node["model"])
            if not part_number and isinstance(node.get("mpn"), str):
                part_number = _clean_text(node["mpn"])
            if not part_number and isinstance(node.get("sku"), str):
                part_number = _clean_text(node["sku"])
            imgs = node.get("image")
            if isinstance(imgs, str):
                imgs = [imgs]
            if isinstance(imgs, list):
                for img in imgs:
                    u = img.get("url") if isinstance(img, dict) else (img if isinstance(img, str) else None)
                    if u:
                        full = urljoin(page_url, u)
                        if full not in images_out:
                            images_out.append(full)
            for prop in node.get("additionalProperty") or []:
                if isinstance(prop, dict) and prop.get("name") and prop.get("value"):
                    k = _clean_text(str(prop["name"]))[:60]
                    v = _clean_text(str(prop["value"]))[:200]
                    if k and v and k not in specs_out:
                        specs_out[k] = v

    # 2. OpenGraph / Title fallback
    og_title = soup.find("meta", property="og:title") or soup.find("meta", attrs={"name": "og:title"})
    if not title and og_title and og_title.get("content"):
        title = _clean_text(og_title["content"])
    if not title and soup.title and soup.title.string:
        title = _clean_text(soup.title.string)

    for prop_name in ("og:image", "og:image:secure_url"):
        for m in soup.find_all("meta", property=prop_name):
            c = m.get("content")
            if c:
                full = urljoin(page_url, c)
                if full not in images_out:
                    images_out.append(full)

    # 3. Spec tables (<table><tr><th>/<td>)
    for tr in soup.find_all("tr"):
        cells = tr.find_all(["th", "td"])
        if len(cells) == 2:
            k = _clean_text(cells[0].get_text(" "))
            v = _clean_text(cells[1].get_text(" "))
            if 2 <= len(k) <= 60 and 1 <= len(v) <= 200 and k.lower() not in ("specification", "feature", "details"):
                specs_out.setdefault(k, v)

    # 4. Definition lists (<dl><dt><dd>)
    for dt in soup.find_all("dt"):
        dd = dt.find_next_sibling("dd")
        if dd:
            k = _clean_text(dt.get_text(" "))
            v = _clean_text(dd.get_text(" "))
            if 2 <= len(k) <= 60 and 1 <= len(v) <= 200:
                specs_out.setdefault(k, v)

    # 5. Colon-separated <li> / <p> specs (common on Shopify product descriptions)
    for el in soup.find_all(["li", "p"]):
        txt = _clean_text(el.get_text(" "))
        if ":" in txt and 5 <= len(txt) <= 180:
            k, v = txt.split(":", 1)
            k = k.strip(" -•|")
            v = v.strip()
            if 2 <= len(k) <= 45 and 1 <= len(v) <= 130 and not k.lower().startswith("http"):
                specs_out.setdefault(k, v)

    # Extract compatibility hints if present
    for k, v in list(specs_out.items()):
        if re.search(r"compatib|fitment|suitable\s*for", k, re.I) and v not in compat_out:
            compat_out.append(v)

    # 6. PDF manuals & certificates
    seen_pdfs = set()
    for a in soup.find_all("a", href=True):
        href = a["href"].strip()
        if not href:
            continue
        full = urljoin(page_url, href)
        label = _clean_text(a.get_text(" ")) or Path_name(full)
        is_pdf = ".pdf" in full.lower()
        if not is_pdf and not (_MANUAL_RE.search(label) or _CERT_RE.search(label)):
            continue
        if full in seen_pdfs:
            continue
        seen_pdfs.add(full)
        if _CERT_RE.search(label) or _CERT_RE.search(full):
            certs_out.append({"name": label[:100], "issuer": urlparse(page_url).netloc, "url": full})
        elif is_pdf or _MANUAL_RE.search(label):
            manuals_out.append({"title": label[:100], "url": full})

    # 7. Warranty text
    body_text = _clean_text(soup.get_text(" "))
    w_terms, w_months, comp_w = _extract_warranty_from_text(body_text)

    return title, model_number, part_number, w_terms, w_months, comp_w


def Path_name(url: str) -> str:
    return urlparse(url).path.rsplit("/", 1)[-1] or "Document"


def discover_shopify_catalog(cfg: BrandSiteConfig, cache: HttpCache, force: bool = False) -> List[CatalogCandidate]:
    candidates: List[CatalogCandidate] = []
    for page in range(1, 12):  # Up to 2750 products per Shopify brand
        api_url = f"{cfg.base_url.rstrip('/')}/products.json?limit=250&page={page}"
        res = cache.fetch(
            api_url,
            rate_limit_sec=cfg.rate_limit_sec,
            respect_robots=cfg.respect_robots,
            accept="application/json",
            force=force,
        )
        if not res or res.status_code != 200 or not res.text.strip().startswith("{"):
            break
        try:
            data = json.loads(res.text)
        except Exception:
            break
        products = data.get("products") or []
        if not products:
            break
        for p in products:
            handle = p.get("handle") or ""
            prod_url = f"{cfg.base_url.rstrip('/')}/products/{handle}" if handle else cfg.base_url
            specs: Dict[str, str] = {}
            images = [img["src"] for img in (p.get("images") or []) if isinstance(img, dict) and img.get("src")]
            manuals: List[Dict[str, str]] = []
            certs: List[Dict[str, str]] = []
            compat: List[str] = []

            body_html = p.get("body_html") or ""
            _, model_no, part_no, w_terms, w_months, comp_w = parse_html_details(
                body_html, prod_url, specs, images, manuals, certs, compat
            )

            skus: List[str] = []
            sizes: List[str] = []
            colors: List[str] = []
            options = p.get("options") or []
            opt_names = [str(o.get("name", "")).lower() for o in options if isinstance(o, dict)]

            for v in p.get("variants") or []:
                if not isinstance(v, dict):
                    continue
                if v.get("sku"):
                    skus.append(str(v["sku"]).strip())
                for idx, okey in enumerate(("option1", "option2", "option3")):
                    val = v.get(okey)
                    if not val or str(val).lower() == "default title":
                        continue
                    sval = str(val).strip()
                    oname = opt_names[idx] if idx < len(opt_names) else ""
                    if "color" in oname or "colour" in oname:
                        if sval not in colors:
                            colors.append(sval)
                    elif "size" in oname or "wheel" in oname or "frame" in oname:
                        if sval not in sizes:
                            sizes.append(sval)

            if p.get("product_type"):
                specs.setdefault("Category", str(p["product_type"]).strip())

            candidates.append(
                CatalogCandidate(
                    url=prod_url,
                    title=_clean_text(p.get("title")),
                    brand=cfg.canonical_brand,
                    model_number=model_no,
                    part_number=part_no or (skus[0] if skus else None),
                    skus=skus,
                    sizes=sizes,
                    colors=colors,
                    images=images[:12],
                    specifications=specs,
                    compatibility=compat,
                    manuals=manuals[:6],
                    certificates=certs[:6],
                    warranty_terms=w_terms,
                    warranty_months=w_months,
                    component_warranties=comp_w,
                    raw_handle=handle,
                    from_cache=res.from_cache,
                )
            )
        if len(products) < 250:
            break
    return candidates


def _extract_sitemap_urls(xml_text: str) -> tuple[List[str], List[str]]:
    """Returns (sub_sitemaps, page_urls)."""
    soup = BeautifulSoup(xml_text, "html.parser")
    subs = [loc.get_text(strip=True) for sm in soup.find_all("sitemap") for loc in [sm.find("loc")] if loc]
    urls = [loc.get_text(strip=True) for u in soup.find_all("url") for loc in [u.find("loc")] if loc]
    return subs, urls


def discover_sitemap_and_catalog(
    cfg: BrandSiteConfig,
    cache: HttpCache,
    force: bool = False,
    max_pages: int = 80,
) -> List[CatalogCandidate]:
    """Discovers product pages from XML sitemaps and catalog paths, using Requests + BS4 and Playwright fallback."""
    candidate_urls: List[str] = []
    seen = set()

    # 1. Sitemaps
    for sm_path in cfg.sitemap_paths:
        sm_url = urljoin(cfg.base_url, sm_path)
        res = cache.fetch(sm_url, rate_limit_sec=cfg.rate_limit_sec, respect_robots=cfg.respect_robots, force=force)
        if not res or res.status_code != 200:
            continue
        subs, urls = _extract_sitemap_urls(res.text)
        for sub in subs[:6]:
            if any(k in sub.lower() for k in ("product", "bike", "cycle", "catalog", "store")) or len(subs) <= 3:
                sres = cache.fetch(sub, rate_limit_sec=cfg.rate_limit_sec, respect_robots=cfg.respect_robots, force=force)
                if sres and sres.status_code == 200:
                    _, sub_urls = _extract_sitemap_urls(sres.text)
                    urls.extend(sub_urls)
        for u in urls:
            ul = u.lower()
            if any(skip in ul for skip in ("/blog", "/news", "/cart", "/account", "/privacy", "/terms", "/contact")):
                continue
            if u not in seen:
                seen.add(u)
                candidate_urls.append(u)

    # 2. Catalog paths if sitemap yielded too few URLs
    if len(candidate_urls) < 10 and cfg.catalog_paths:
        for cp in cfg.catalog_paths:
            cat_url = urljoin(cfg.base_url, cp)
            res = cache.fetch(cat_url, rate_limit_sec=cfg.rate_limit_sec, respect_robots=cfg.respect_robots, force=force)
            if not res or res.status_code != 200 or len(res.text) < 1500:
                res = cache.fetch_playwright(cat_url, rate_limit_sec=cfg.rate_limit_sec, respect_robots=cfg.respect_robots, force=force)
            if not res or res.status_code != 200:
                continue
            soup = BeautifulSoup(res.text, "html.parser")
            base_host = urlparse(cfg.base_url).netloc
            for a in soup.find_all("a", href=True):
                full = urljoin(cat_url, a["href"])
                p = urlparse(full)
                if p.netloc != base_host:
                    continue
                pl = p.path.lower()
                if any(k in pl for k in ("/product", "/bike", "/cycle", "/e-cycle", "/scooter", "/p/")):
                    clean = f"{p.scheme}://{p.netloc}{p.path}"
                    if clean not in seen:
                        seen.add(clean)
                        candidate_urls.append(clean)

    # Prioritize URLs that look like product pages
    def _prio(u: str) -> int:
        ul = u.lower()
        if "/products/" in ul or "/product/" in ul or "/bikes/" in ul or "/cycles/" in ul:
            return 0
        return 1

    candidate_urls.sort(key=_prio)
    results: List[CatalogCandidate] = []
    for u in candidate_urls[:max_pages]:
        res = cache.fetch(u, rate_limit_sec=cfg.rate_limit_sec, respect_robots=cfg.respect_robots, force=force)
        if not res or res.status_code != 200:
            continue
        specs: Dict[str, str] = {}
        images: List[str] = []
        manuals: List[Dict[str, str]] = []
        certs: List[Dict[str, str]] = []
        compat: List[str] = []
        title, model_no, part_no, w_terms, w_months, comp_w = parse_html_details(
            res.text, u, specs, images, manuals, certs, compat
        )
        # If JS-rendered page had no specs and no images, try Playwright once
        if not specs and not images and len(results) < 15:
            pw_res = cache.fetch_playwright(u, rate_limit_sec=cfg.rate_limit_sec, respect_robots=cfg.respect_robots, force=force)
            if pw_res and pw_res.status_code == 200:
                title2, model2, part2, wt2, wm2, cw2 = parse_html_details(
                    pw_res.text, u, specs, images, manuals, certs, compat
                )
                title = title2 or title
                model_no = model2 or model_no
                part_no = part2 or part_no
                w_terms = wt2 or w_terms
                w_months = wm2 or w_months
                comp_w = cw2 or comp_w

        if not title:
            continue
        results.append(
            CatalogCandidate(
                url=u,
                title=title,
                brand=cfg.canonical_brand,
                model_number=model_no,
                part_number=part_no,
                images=images[:12],
                specifications=specs,
                compatibility=compat,
                manuals=manuals[:6],
                certificates=certs[:6],
                warranty_terms=w_terms,
                warranty_months=w_months,
                component_warranties=comp_w,
                from_cache=res.from_cache,
            )
        )
    return results


def discover_brand_catalog(cfg: BrandSiteConfig, cache: HttpCache, force: bool = False) -> List[CatalogCandidate]:
    """Discovers and caches the official product catalog for a brand."""
    cache_file = cache.cache_dir / f"catalog_{re.sub(r'[^a-z0-9]+', '_', cfg.canonical_brand.lower())}.json"
    if not force and cache_file.exists():
        import time
        if time.time() - cache_file.stat().st_mtime < 86400 * 3:
            try:
                raw = json.loads(cache_file.read_text(encoding="utf-8"))
                return [CatalogCandidate(**item) for item in raw]
            except Exception:
                pass

    if cfg.platform == "shopify":
        items = discover_shopify_catalog(cfg, cache, force=force)
        if not items:
            items = discover_sitemap_and_catalog(cfg, cache, force=force)
    else:
        items = discover_sitemap_and_catalog(cfg, cache, force=force)

    # Also fetch brand-level warranty page once if configured
    if cfg.warranty_url and items:
        w_res = cache.fetch(cfg.warranty_url, rate_limit_sec=cfg.rate_limit_sec, respect_robots=cfg.respect_robots, force=force)
        if w_res and w_res.status_code == 200:
            soup = BeautifulSoup(w_res.text, "html.parser")
            bw_terms, bw_months, bw_comp = _extract_warranty_from_text(_clean_text(soup.get_text(" ")))
            if bw_terms or bw_comp:
                for it in items:
                    if not it.warranty_terms:
                        it.warranty_terms = bw_terms
                        it.warranty_months = bw_months
                    if not it.component_warranties and bw_comp:
                        it.component_warranties = bw_comp

    try:
        cache_file.write_text(json.dumps([it.__dict__ for it in items], indent=2), encoding="utf-8")
    except Exception:
        pass
    return items
