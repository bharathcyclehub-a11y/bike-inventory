"""Deterministic brand, model, and variant matching against official catalogs."""
from dataclasses import dataclass
import re
from typing import List, Optional

from extractors import CatalogCandidate


_NOISE_TOKENS = {
    "cycle", "cycles", "bicycle", "bicycles", "bike", "bikes", "mtb", "with", "without",
    "charger", "speed", "sp", "disc", "ss", "ms", "rf", "ibc", "tt", "wb", "ph", "dd",
    "alloy", "steel", "matt", "glossy", "black", "blk", "blue", "blu", "red", "white",
    "wht", "green", "grn", "yellow", "ylw", "grey", "gry", "orange", "org", "pink",
    "silver", "slv", "teal", "olive", "ffbc", "embc", "bic", "ebike", "ecyc", "old",
}

_SIZE_RE = re.compile(r"\b(12|14|16|20|24|26|27\.5|28|29|700c)\s*t?\b", re.I)


@dataclass
class MatchResult:
    candidate: CatalogCandidate
    confidence: str  # "HIGH" | "MEDIUM"
    score: float
    reason: str


def _tokenize_model(text: str, brand_name: Optional[str] = None) -> List[str]:
    brand_tokens = set(re.sub(r"[^a-z0-9]+", " ", (brand_name or "").lower()).split())
    cleaned = re.sub(r"[^a-z0-9.\s]", " ", (text or "").lower())
    tokens = []
    for tok in cleaned.split():
        tok = tok.strip(".")
        if len(tok) < 2:
            continue
        if tok in _NOISE_TOKENS or tok in brand_tokens:
            continue
        if tok not in tokens:
            tokens.append(tok)
    return tokens


def _extract_sizes(text: str) -> set[str]:
    return {m.group(1).lower() for m in _SIZE_RE.finditer(text or "")}


def match_product_to_catalog(
    db_product: dict,
    catalog: List[CatalogCandidate],
) -> Optional[MatchResult]:
    if not catalog:
        return None

    sku = (db_product.get("sku") or "").strip().lower()
    model_no = (db_product.get("model_number") or "").strip().lower()
    part_no = (db_product.get("part_number") or "").strip().lower()
    name = db_product.get("name") or ""
    brand = db_product.get("brand_name") or ""
    size_label = db_product.get("size_label") or ""

    db_tokens = _tokenize_model(name, brand)
    db_sizes = _extract_sizes(f"{name} {size_label}")

    best: Optional[MatchResult] = None

    for cand in catalog:
        # 1. Exact SKU / MPN / Part Number match -> HIGH
        cand_codes = {
            c.lower()
            for c in ([cand.model_number, cand.part_number] + cand.skus)
            if c and len(c.strip()) >= 4
        }
        if (sku and sku in cand_codes) or (model_no and model_no in cand_codes) or (part_no and part_no in cand_codes):
            return MatchResult(
                candidate=cand,
                confidence="HIGH",
                score=1.0,
                reason="Exact SKU / part number match on official website",
            )

        if not db_tokens:
            continue

        cand_text = f"{cand.title} {cand.raw_handle or ''} {cand.model_number or ''}".lower()
        cand_tokens = set(_tokenize_model(cand_text, cand.brand))
        if not cand_tokens:
            continue

        matched = [t for t in db_tokens if t in cand_tokens or t in cand_text]
        if not matched:
            continue

        # Strong token requirement: at least 2 tokens or 1 long alphanumeric model token >= 4 chars
        long_matched = [t for t in matched if len(t) >= 4 or any(ch.isdigit() for ch in t)]
        if not long_matched:
            continue

        recall = len(matched) / max(1, len(db_tokens))
        cand_sizes = _extract_sizes(f"{cand.title} {' '.join(cand.sizes)}")

        size_conflict = bool(db_sizes and cand_sizes and db_sizes.isdisjoint(cand_sizes))
        size_match = bool(db_sizes and cand_sizes and not db_sizes.isdisjoint(cand_sizes))

        score = recall
        if size_match:
            score += 0.15
        if size_conflict:
            score -= 0.25

        if score >= 0.72 and len(matched) >= 2 and not size_conflict:
            conf = "HIGH"
            reason = f"Exact model & variant match ({', '.join(matched[:4])})"
        elif score >= 0.45 and len(long_matched) >= 1:
            conf = "MEDIUM"
            reason = (
                f"Partial model match ({', '.join(matched[:4])}); "
                + ("wheel/size variant differs" if size_conflict else "queued for human review")
            )
        else:
            continue

        if best is None or score > best.score:
            best = MatchResult(candidate=cand, confidence=conf, score=score, reason=reason)

    return best
