"""Official brand website configurations for BCH Product Master.

One canonical website configuration per brand, with aliases for variations
present in the BCH inventory database (typos, parent companies, abbreviations).
Zero AI/LLM dependencies.
"""
from dataclasses import dataclass, field
import re
from typing import Dict, List, Optional


@dataclass(frozen=True)
class BrandSiteConfig:
    canonical_brand: str
    base_url: str
    platform: str  # "shopify" | "sitemap_html" | "playwright_catalog"
    aliases: List[str] = field(default_factory=list)
    catalog_paths: List[str] = field(default_factory=list)
    sitemap_paths: List[str] = field(default_factory=lambda: ["/sitemap.xml"])
    warranty_url: Optional[str] = None
    rate_limit_sec: float = 1.0
    respect_robots: bool = True
    notes: str = ""


BRAND_CONFIGS: List[BrandSiteConfig] = [
    BrandSiteConfig(
        canonical_brand="HERO",
        base_url="https://www.herocycles.com",
        platform="shopify",
        aliases=["HERO", "HERO CYCLES"],
        warranty_url="https://www.herocycles.com/pages/warranty",
    ),
    BrandSiteConfig(
        canonical_brand="HERO LECTRO",
        base_url="https://www.herolectro.com",
        platform="shopify",
        aliases=["LECTRO", "HERO LECTRO"],
        warranty_url="https://www.herolectro.com/pages/warranty",
    ),
    BrandSiteConfig(
        canonical_brand="STRYDER",
        base_url="https://www.stryderbikes.com",
        platform="shopify",
        aliases=["STRYDER", "TATA", "TATA STRYDER"],
        warranty_url="https://www.stryderbikes.com/pages/warranty-policy",
    ),
    BrandSiteConfig(
        canonical_brand="EMotorad",
        base_url="https://www.emotorad.com",
        platform="sitemap_html",
        aliases=["EMOTORAD", "E MOTORAD", "EM"],
        catalog_paths=["/cycles", "/e-cycles"],
        warranty_url="https://www.emotorad.com/warranty",
    ),
    BrandSiteConfig(
        canonical_brand="RALEIGH",
        base_url="https://www.raleigh.co.uk",
        platform="sitemap_html",
        aliases=["RALEIGH", "RALIEGH", "RALEIGY"],
        catalog_paths=["/gb/en/bikes", "/gb/en/accessories"],
    ),
    BrandSiteConfig(
        canonical_brand="NINETY ONE",
        base_url="https://www.outdoors91.com",
        platform="shopify",
        aliases=["NINETY ONE", "NINETYONE", "ALPHAVECTOR INDIA PVT.LTD", "ALPHAVECTOR"],
        warranty_url="https://www.outdoors91.com/pages/warranty",
    ),
    BrandSiteConfig(
        canonical_brand="HORNBACK",
        base_url="https://www.hornback.in",
        platform="shopify",
        aliases=["HORNBACK"],
    ),
    BrandSiteConfig(
        canonical_brand="CRADIAC",
        base_url="https://www.cradiac.com",
        platform="shopify",
        aliases=["CRADIAC"],
    ),
    BrandSiteConfig(
        canonical_brand="FIREFOX",
        base_url="https://www.firefoxbikes.com",
        platform="shopify",
        aliases=["FIREFOX", "FIRE FOX"],
    ),
    BrandSiteConfig(
        canonical_brand="SCHNELL",
        base_url="https://www.schnellbikes.com",
        platform="sitemap_html",
        aliases=["SCHNELL"],
        catalog_paths=["/bikes", "/bicycles", "/products"],
    ),
    BrandSiteConfig(
        canonical_brand="HERCULES",
        base_url="https://hercules.in",
        platform="sitemap_html",
        aliases=["HERCULES"],
        catalog_paths=["/bikes", "/cycles"],
    ),
    BrandSiteConfig(
        canonical_brand="BSA",
        base_url="https://bsacycles.in",
        platform="sitemap_html",
        aliases=["BSA"],
        catalog_paths=["/cycles", "/bikes"],
    ),
    BrandSiteConfig(
        canonical_brand="MONTRA",
        base_url="https://montra.in",
        platform="sitemap_html",
        aliases=["MONTRA"],
        catalog_paths=["/bikes"],
    ),
    BrandSiteConfig(
        canonical_brand="POLYGON",
        base_url="https://www.polygonbikes.com",
        platform="sitemap_html",
        aliases=["POLYGON"],
        catalog_paths=["/bikes"],
    ),
    BrandSiteConfig(
        canonical_brand="SHIMANO",
        base_url="https://bike.shimano.com",
        platform="sitemap_html",
        aliases=["SHIMANO"],
        catalog_paths=["/en-EU/product.html"],
    ),
    BrandSiteConfig(
        canonical_brand="CULTSPORT",
        base_url="https://www.cult.fit",
        platform="sitemap_html",
        aliases=["CULTSPORT", "CULT SPORT"],
    ),
    BrandSiteConfig(
        canonical_brand="SUNCROSS",
        base_url="https://www.suncrossbikes.com",
        platform="sitemap_html",
        aliases=["SUNCROSS"],
        catalog_paths=["/bicycles", "/products"],
    ),
    BrandSiteConfig(
        canonical_brand="KROSS",
        base_url="https://www.krossbikes.in",
        platform="sitemap_html",
        aliases=["KROSS"],
        catalog_paths=["/bicycles", "/bikes"],
    ),
    BrandSiteConfig(
        canonical_brand="AVON",
        base_url="https://www.avoncycles.com",
        platform="sitemap_html",
        aliases=["AVON"],
        catalog_paths=["/cycles", "/bicycles"],
    ),
    BrandSiteConfig(
        canonical_brand="RALSON",
        base_url="https://www.ralson.com",
        platform="sitemap_html",
        aliases=["RALSON"],
        catalog_paths=["/products"],
    ),
    BrandSiteConfig(
        canonical_brand="VESCO",
        base_url="https://www.vescocycles.com",
        platform="shopify",
        aliases=["VESCO"],
    ),
    BrandSiteConfig(
        canonical_brand="HRX",
        base_url="https://www.hrxbrand.com",
        platform="sitemap_html",
        aliases=["HRX"],
    ),
]


def _norm_brand(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (name or "").lower()).strip()


_ALIAS_INDEX: Dict[str, BrandSiteConfig] = {}
for _cfg in BRAND_CONFIGS:
    _ALIAS_INDEX[_norm_brand(_cfg.canonical_brand)] = _cfg
    for _alias in _cfg.aliases:
        _ALIAS_INDEX[_norm_brand(_alias)] = _cfg


def resolve_brand_config(brand_name: Optional[str]) -> Optional[BrandSiteConfig]:
    norm = _norm_brand(brand_name or "")
    if not norm:
        return None
    if norm in _ALIAS_INDEX:
        return _ALIAS_INDEX[norm]
    # Substring fallback only for unambiguous canonical tokens >= 5 chars
    for key, cfg in _ALIAS_INDEX.items():
        if len(key) >= 5 and key in norm:
            return cfg
    return None
