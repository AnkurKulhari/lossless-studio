"""Read-only metadata suggestions. Only explicit online searches contact a service."""
import os
import threading
import time
from urllib.parse import urlencode

from backend.api.webclient import ServiceUnavailable, check_status, parse_json, urllib_transport, user_agent

_lookup_lock = threading.Lock()
_next_lookup = 0.0


def _results(service: str, url: str, params: dict) -> list[dict]:
    global _next_lookup
    with _lookup_lock:
        if time.monotonic() < _next_lookup:
            raise ServiceUnavailable("Please wait a moment before searching again.")
        _next_lookup = time.monotonic() + 0.4
    status, headers, body = urllib_transport(url + "?" + urlencode(params), {"User-Agent": user_agent()}, 10)
    check_status(status, headers, service)
    data = parse_json(body, service)
    if not isinstance(data, dict) or not isinstance(data.get("results"), list) or data.get("status") == "error":
        raise ServiceUnavailable(f"{service} could not complete the lookup.")
    return [r for r in data["results"] if isinstance(r, dict)]


def identify(fingerprint: str, duration: float) -> list[dict]:
    key = os.environ.get("LOSSLESS_ACOUSTID_KEY", "").strip()
    if not key:
        raise ServiceUnavailable("Set LOSSLESS_ACOUSTID_KEY on the backend to enable AcoustID.")
    results = _results("AcoustID", "https://api.acoustid.org/v2/lookup", {
        "client": key, "fingerprint": fingerprint, "duration": round(duration),
        "meta": "recordings releasegroups compress",
    })
    matches = []
    for result in results:
        for recording in result.get("recordings") or []:
            if not isinstance(recording, dict) or not recording.get("title"):
                continue
            artist = "".join(str(a.get("name", "")) + str(a.get("joinphrase", ""))
                             for a in recording.get("artists") or [] if isinstance(a, dict))
            for group in recording.get("releasegroups") or [{}]:
                if isinstance(group, dict):
                    tags = {"title": recording["title"], "artist": artist, "album": group.get("title")}
                    if tags not in matches:
                        matches.append(tags)
                    if len(matches) == 8:
                        return matches
    return matches


def search_songs(term: str) -> list[dict]:
    results = _results("iTunes", "https://itunes.apple.com/search", {
        "media": "music", "entity": "song", "limit": 8, "term": term,
    })
    return [{
        "title": r.get("trackName"), "artist": r.get("artistName"), "album": r.get("collectionName"),
        "album_artist": r.get("collectionArtistName"), "date": str(r.get("releaseDate") or "")[:10],
        "genre": r.get("primaryGenreName"), "track_number": r.get("trackNumber"), "track_total": r.get("trackCount"),
        "disc_number": r.get("discNumber"), "disc_total": r.get("discCount"),
    } for r in results if r.get("trackName")]
