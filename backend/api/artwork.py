"""Find missing album artwork online and embed it into the album's files.

MusicBrainz release-group search, then the Cover Art Archive front image at
1200 px; if that finds nothing, iTunes Search at 1200x1200. Only the album
title and artist are sent.
"""

from __future__ import annotations

import logging
import re
import threading
import time
import unicodedata
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from backend.api.webclient import ServiceUnavailable, Transport, check_status, parse_json, urllib_transport, user_agent
from backend.db import Library
from backend.db.models import Cover
from backend.db.tagger import embed_album_cover, remove_album_cover
from backend.db.tags import embedded_picture_hashes, sniff_image_mime
from backend.dsp import Container, sniff_container

log = logging.getLogger(__name__)

MAX_ARTWORK_BYTES = 5 * 1024 * 1024
_WRITABLE = frozenset({Container.FLAC, Container.WAV, Container.MP4})


def accept_image(data: bytes) -> Cover | None:
    """A ``Cover`` when ``data`` is a JPEG or PNG of at most 5 MiB, judged by its bytes."""
    if not data or len(data) > MAX_ARTWORK_BYTES:
        return None
    mime = sniff_image_mime(data)
    return Cover(bytes(data), mime) if mime in ("image/jpeg", "image/png") else None


def normalize_name(s: str) -> str:
    s = unicodedata.normalize("NFKC", s).casefold()
    s = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", s)
    s = "".join(c for c in unicodedata.normalize("NFKD", s) if not unicodedata.combining(c))
    return re.sub(r"[^0-9a-z\u00c0-\uffff]+", " ", s).strip()


def _lucene(s: str) -> str:
    return s.replace("\\", "\\\\").replace('"', '\\"')


class ArtworkFinder:
    def __init__(self, transport: Transport = urllib_transport, *, timeout_s: float = 10.0,
                 mb_interval_s: float = 1.0) -> None:
        self._transport = transport
        self._timeout = timeout_s
        self._mb_interval = mb_interval_s
        self._mb_lock = threading.Lock()
        self._mb_last = 0.0

    def _fetch(self, url: str, service: str) -> tuple[int, bytes]:
        status, headers, body = self._transport(url, {"User-Agent": user_agent(), "Accept": "*/*"}, self._timeout)
        check_status(status, headers, service)
        return status, body

    def _musicbrainz(self, album: str, artist: str) -> str | None:
        q = f'releasegroup:"{_lucene(album)}" AND artist:"{_lucene(artist)}"'
        url = "https://musicbrainz.org/ws/2/release-group/?" + urllib.parse.urlencode({"query": q, "fmt": "json", "limit": "5"})
        with self._mb_lock:
            wait = self._mb_last + self._mb_interval - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            try:
                status, body = self._fetch(url, "MusicBrainz")
            finally:
                self._mb_last = time.monotonic()
        if status != 200:
            return None
        for rg in parse_json(body, "MusicBrainz").get("release-groups", []):
            if int(rg.get("score", 0)) >= 90 and rg.get("id"):
                return str(rg["id"])
        return None

    def _itunes(self, album: str, artist: str) -> str | None:
        url = "https://itunes.apple.com/search?" + urllib.parse.urlencode(
            {"term": f"{artist} {album}", "media": "music", "entity": "album", "limit": "10"})
        status, body = self._fetch(url, "iTunes")
        if status != 200:
            return None
        want = (normalize_name(album), normalize_name(artist))
        for r in parse_json(body, "iTunes").get("results", []):
            art = str(r.get("artworkUrl100") or "")
            got = (normalize_name(str(r.get("collectionName") or "")), normalize_name(str(r.get("artistName") or "")))
            if got == want and "/100x100bb." in art:
                return art.replace("/100x100bb.", "/1200x1200bb.")
        return None

    def _download(self, url: str, service: str) -> Cover | None:
        status, body = self._fetch(url, service)
        return accept_image(body) if status == 200 else None

    def find(self, album: str, artist: str) -> tuple[str, Cover] | None:
        """``(source, cover)`` or ``None``. Raises ``ServiceUnavailable``."""
        mbid = self._musicbrainz(album, artist)
        if mbid:
            cover = self._download(f"https://coverartarchive.org/release-group/{mbid}/front-1200", "Cover Art Archive")
            if cover:
                return "coverartarchive", cover
        url = self._itunes(album, artist)
        if url:
            cover = self._download(url, "iTunes")
            if cover:
                return "itunes", cover
        return None


@dataclass
class ArtworkService:
    library: Library
    finder: ArtworkFinder
    _memory: set[int] = field(default_factory=set)
    _locks: dict[int, threading.Lock] = field(default_factory=dict)
    _guard: threading.Lock = field(default_factory=threading.Lock)

    def _album_lock(self, album_id: int) -> threading.Lock:
        with self._guard:
            return self._locks.setdefault(album_id, threading.Lock())

    def _result(self, status: str, album: Any = None, **kw: Any) -> dict[str, Any]:
        out = {"status": status, "album_id": album["id"] if album else None,
               "album_title": album["title"] if album else None, "cover_sha256": None,
               "source": None, "applied": 0, "failed": [], "remembered": False, "message": None}
        out.update(kw)
        return out

    def fetch_for_track(self, track_id: int) -> dict[str, Any]:
        track = self.library.get_track(track_id)
        if track is None:
            raise KeyError(track_id)
        album_id = track["album_id"]
        artist = (track["album_artist"] or track["artist"] or "").strip()
        album = self.library.get_album(album_id) if album_id is not None else None
        if album is None or not artist:
            return self._result("skipped", album)
        if album["cover_sha256"]:
            return self._result("present", album, cover_sha256=album["cover_sha256"])
        if album_id in self._memory:
            return self._result("not_found", album, remembered=True)
        with self._album_lock(album_id):
            album = self.library.get_album(album_id)
            if album is None:
                return self._result("skipped")
            if album["cover_sha256"]:
                return self._result("present", album, cover_sha256=album["cover_sha256"])
            if album_id in self._memory:
                return self._result("not_found", album, remembered=True)
            try:
                found = self.finder.find(album["title"], artist)
            except ServiceUnavailable as exc:
                return self._result("unavailable", album, message=str(exc))
            if found is None:
                self._memory.add(album_id)
                return self._result("not_found", album)
            source, cover = found
            targets = []
            for tid in self.library.album_track_ids(album_id):
                row = self.library.get_track(tid)
                path = Path(row["file_path"])
                try:
                    if sniff_container(path) in _WRITABLE and not embedded_picture_hashes(path):
                        targets.append(tid)
                except Exception as exc:
                    log.warning("cannot check artwork for %s: %s", path, exc)
            results = embed_album_cover(self.library, targets, cover)
            self.library.set_album_cover(album_id, cover)
            applied = sum(r.ok for r in results)
            failed = [{"track_id": r.track_id, "error": r.error or "failed"} for r in results if not r.ok]
            return self._result("applied" if applied else "stored_only", album, cover_sha256=cover.sha256,
                                source=source, applied=applied, failed=failed)

    def undo(self, album_id: int, sha256: str) -> dict[str, Any]:
        with self._album_lock(album_id):
            if self.library.get_album(album_id) is None:
                raise KeyError(album_id)
            ids = self.library.album_track_ids(album_id)
            removed, skipped, failures = remove_album_cover(self.library, ids, sha256)
            cleared = removed > 0 and self.library.clear_album_cover_if(album_id, sha256)
            if cleared:
                self._memory.add(album_id)
        return {"removed": removed, "skipped": skipped, "cover_cleared": cleared,
                "failed": [{"track_id": r.track_id, "error": r.error or "failed"} for r in failures]}
