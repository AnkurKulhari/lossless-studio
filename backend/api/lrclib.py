"""LRCLIB lyrics lookup (https://lrclib.net/docs)."""

from __future__ import annotations

import threading
import time
import urllib.parse
from dataclasses import dataclass
from typing import Any, Literal

from backend.api.webclient import Transport, check_status, parse_json, urllib_transport, user_agent


@dataclass(frozen=True)
class LookupResult:
    status: Literal["found", "not_found", "instrumental"]
    match: dict[str, Any] | None
    text: str | None


class LrclibClient:
    def __init__(self, transport: Transport = urllib_transport, *, base_url: str = "https://lrclib.net",
                 timeout_s: float = 10.0, min_interval_s: float = 0.3) -> None:
        self._transport = transport
        self._base = base_url.rstrip("/")
        self._timeout = timeout_s
        self._interval = min_interval_s
        self._lock = threading.Lock()
        self._last = 0.0

    def _get(self, path: str, params: dict[str, str]) -> tuple[int, Any]:
        url = f"{self._base}{path}?{urllib.parse.urlencode(params)}"
        headers = {"User-Agent": user_agent(), "Lrclib-Client": user_agent(), "Accept": "application/json"}
        with self._lock:
            wait = self._last + self._interval - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            try:
                status, res_headers, body = self._transport(url, headers, self._timeout)
            finally:
                self._last = time.monotonic()
        check_status(status, res_headers, "LRCLIB")
        return status, (parse_json(body, "LRCLIB") if status == 200 else None)

    def lookup(self, title: str, artist: str, album: str | None, duration_s: float | None) -> LookupResult:
        params = {"track_name": title, "artist_name": artist}
        if album:
            params["album_name"] = album
        if duration_s is not None and 1 <= round(duration_s) <= 3600:
            params["duration"] = str(round(duration_s))
        status, record = self._get("/api/get", params)
        if status == 404 or not isinstance(record, dict):
            _, results = self._get("/api/search", {"track_name": title, "artist_name": artist})
            record = None
            for r in results if isinstance(results, list) else []:
                if not isinstance(r, dict):
                    continue
                if duration_s is None or abs(float(r.get("duration") or 0) - duration_s) <= 3:
                    record = r
                    break
        if record is None:
            return LookupResult("not_found", None, None)
        match = {
            "lrclib_id": int(record.get("id") or 0),
            "track_name": str(record.get("trackName") or ""),
            "artist_name": str(record.get("artistName") or ""),
            "album_name": str(record.get("albumName") or ""),
            "duration_s": float(record.get("duration") or 0),
        }
        synced = (record.get("syncedLyrics") or "").strip()
        plain = (record.get("plainLyrics") or "").strip()
        if record.get("instrumental") or not (synced or plain):
            return LookupResult("instrumental", match, None)
        return LookupResult("found", match, synced or plain)
