"""HTTP caching, robots.txt compliance, rate limiting, retries, and Playwright fallback."""
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import threading
import time
from typing import Dict, Optional
from urllib.parse import urlparse
from urllib.robotparser import RobotFileParser

import requests


USER_AGENT = "Mozilla/5.0 (compatible; BCH-Product-Master-Scraper/1.0; +https://bharathcyclehub.local)"


@dataclass
class FetchResult:
    url: str
    status_code: int
    text: str
    content_type: str
    from_cache: bool
    content_hash: str


class DomainRateLimiter:
    """Thread-safe per-domain rate limiter."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._next_allowed: Dict[str, float] = {}

    def wait(self, domain: str, min_interval_sec: float) -> None:
        while True:
            with self._lock:
                now = time.monotonic()
                target = self._next_allowed.get(domain, 0.0)
                if now >= target:
                    self._next_allowed[domain] = now + max(0.2, min_interval_sec)
                    return
                delay = target - now
            time.sleep(min(delay, 2.0))


class HttpCache:
    """Disk-backed HTTP cache with ETag/Last-Modified, robots.txt, and retries."""

    def __init__(self, cache_dir: Path, default_ttl_sec: int = 86400 * 3) -> None:
        self.cache_dir = cache_dir
        self.http_dir = cache_dir / "http"
        self.http_dir.mkdir(parents=True, exist_ok=True)
        self.default_ttl_sec = default_ttl_sec
        self.rate_limiter = DomainRateLimiter()
        self._robots_lock = threading.Lock()
        self._robots: Dict[str, Optional[RobotFileParser]] = {}
        self._session = requests.Session()
        self._session.headers.update({
            "User-Agent": USER_AGENT,
            "Accept-Language": "en-IN,en;q=0.9",
        })

    def _key_paths(self, url: str) -> tuple[Path, Path]:
        digest = hashlib.sha256(url.encode("utf-8")).hexdigest()
        return self.http_dir / f"{digest}.meta.json", self.http_dir / f"{digest}.body"

    def is_allowed(self, url: str, respect_robots: bool = True) -> tuple[bool, float]:
        if not respect_robots:
            return True, 0.0
        parsed = urlparse(url)
        origin = f"{parsed.scheme}://{parsed.netloc}"
        with self._robots_lock:
            rp = self._robots.get(origin)
            loaded = origin in self._robots
        if not loaded:
            robots_url = f"{origin}/robots.txt"
            rp_new = RobotFileParser()
            try:
                resp = self._session.get(robots_url, timeout=6)
                if resp.status_code == 200 and resp.text:
                    rp_new.parse(resp.text.splitlines())
                else:
                    rp_new = None  # No robots.txt -> allowed
            except Exception:
                rp_new = None
            with self._robots_lock:
                self._robots[origin] = rp_new
                rp = rp_new
        if rp is None:
            return True, 0.0
        allowed = rp.can_fetch(USER_AGENT, url) or rp.can_fetch("*", url)
        delay = 0.0
        try:
            cd = rp.crawl_delay(USER_AGENT) or rp.crawl_delay("*")
            if cd:
                delay = float(cd)
        except Exception:
            pass
        return allowed, delay

    def fetch(
        self,
        url: str,
        *,
        rate_limit_sec: float = 1.0,
        respect_robots: bool = True,
        ttl_sec: Optional[int] = None,
        force: bool = False,
        accept: str = "text/html,application/xhtml+xml,application/json,application/xml;q=0.9,*/*;q=0.8",
        max_retries: int = 3,
    ) -> Optional[FetchResult]:
        allowed, robots_delay = self.is_allowed(url, respect_robots=respect_robots)
        if not allowed:
            return None

        ttl = self.default_ttl_sec if ttl_sec is None else ttl_sec
        meta_path, body_path = self._key_paths(url)
        cached_meta: dict = {}
        if meta_path.exists() and body_path.exists():
            try:
                cached_meta = json.loads(meta_path.read_text(encoding="utf-8"))
                age = time.time() - float(cached_meta.get("fetched_at", 0))
                if not force and age < ttl:
                    body = body_path.read_text(encoding="utf-8", errors="replace")
                    return FetchResult(
                        url=cached_meta.get("final_url", url),
                        status_code=int(cached_meta.get("status_code", 200)),
                        text=body,
                        content_type=cached_meta.get("content_type", ""),
                        from_cache=True,
                        content_hash=cached_meta.get("content_hash", ""),
                    )
            except Exception:
                cached_meta = {}

        headers = {"Accept": accept}
        if cached_meta.get("etag"):
            headers["If-None-Match"] = cached_meta["etag"]
        if cached_meta.get("last_modified"):
            headers["If-Modified-Since"] = cached_meta["last_modified"]

        domain = urlparse(url).netloc.lower()
        effective_delay = max(rate_limit_sec, robots_delay)

        for attempt in range(max_retries):
            self.rate_limiter.wait(domain, effective_delay)
            try:
                resp = self._session.get(url, headers=headers, timeout=12)
                if resp.status_code == 304 and body_path.exists():
                    body = body_path.read_text(encoding="utf-8", errors="replace")
                    cached_meta["fetched_at"] = time.time()
                    meta_path.write_text(json.dumps(cached_meta), encoding="utf-8")
                    return FetchResult(
                        url=cached_meta.get("final_url", url),
                        status_code=200,
                        text=body,
                        content_type=cached_meta.get("content_type", ""),
                        from_cache=True,
                        content_hash=cached_meta.get("content_hash", ""),
                    )
                if resp.status_code in (429, 500, 502, 503, 504):
                    time.sleep(min(8.0, 1.5 * (2 ** attempt)))
                    continue
                if resp.status_code >= 400:
                    return FetchResult(
                        url=resp.url,
                        status_code=resp.status_code,
                        text="",
                        content_type=resp.headers.get("Content-Type", ""),
                        from_cache=False,
                        content_hash="",
                    )
                text = resp.text
                content_hash = hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()
                meta = {
                    "url": url,
                    "final_url": resp.url,
                    "status_code": resp.status_code,
                    "content_type": resp.headers.get("Content-Type", ""),
                    "etag": resp.headers.get("ETag"),
                    "last_modified": resp.headers.get("Last-Modified"),
                    "fetched_at": time.time(),
                    "content_hash": content_hash,
                }
                meta_path.write_text(json.dumps(meta), encoding="utf-8")
                body_path.write_text(text, encoding="utf-8")
                return FetchResult(
                    url=resp.url,
                    status_code=resp.status_code,
                    text=text,
                    content_type=meta["content_type"],
                    from_cache=False,
                    content_hash=content_hash,
                )
            except requests.RequestException:
                if attempt < max_retries - 1:
                    time.sleep(min(8.0, 1.5 * (2 ** attempt)))
                    continue
                return None
        return None

    def fetch_playwright(
        self,
        url: str,
        *,
        rate_limit_sec: float = 1.5,
        respect_robots: bool = True,
        ttl_sec: Optional[int] = None,
        force: bool = False,
    ) -> Optional[FetchResult]:
        """Playwright fallback for JS-rendered pages; uses signed Edge browser on Windows."""
        allowed, robots_delay = self.is_allowed(url, respect_robots=respect_robots)
        if not allowed:
            return None

        pw_key = f"pw::{url}"
        ttl = self.default_ttl_sec if ttl_sec is None else ttl_sec
        meta_path, body_path = self._key_paths(pw_key)
        if not force and meta_path.exists() and body_path.exists():
            try:
                cached_meta = json.loads(meta_path.read_text(encoding="utf-8"))
                if time.time() - float(cached_meta.get("fetched_at", 0)) < ttl:
                    body = body_path.read_text(encoding="utf-8", errors="replace")
                    return FetchResult(
                        url=cached_meta.get("final_url", url),
                        status_code=200,
                        text=body,
                        content_type="text/html",
                        from_cache=True,
                        content_hash=cached_meta.get("content_hash", ""),
                    )
            except Exception:
                pass

        domain = urlparse(url).netloc.lower()
        self.rate_limiter.wait(domain, max(rate_limit_sec, robots_delay))
        try:
            from playwright.sync_api import sync_playwright
            with sync_playwright() as p:
                try:
                    browser = p.chromium.launch(channel="msedge", headless=True)
                except Exception:
                    browser = p.chromium.launch(headless=True)
                page = browser.new_page(user_agent=USER_AGENT)
                page.goto(url, wait_until="domcontentloaded", timeout=20000)
                page.wait_for_timeout(1800)
                html = page.content()
                final_url = page.url
                browser.close()
            content_hash = hashlib.sha256(html.encode("utf-8", errors="replace")).hexdigest()
            meta = {
                "url": url,
                "final_url": final_url,
                "status_code": 200,
                "content_type": "text/html",
                "fetched_at": time.time(),
                "content_hash": content_hash,
            }
            meta_path.write_text(json.dumps(meta), encoding="utf-8")
            body_path.write_text(html, encoding="utf-8")
            return FetchResult(
                url=final_url,
                status_code=200,
                text=html,
                content_type="text/html",
                from_cache=False,
                content_hash=content_hash,
            )
        except Exception:
            return None
