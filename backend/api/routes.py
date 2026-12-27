"""HTTP endpoints for scanning, browsing, analysis reports, tagging and streaming."""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
from enum import StrEnum
from io import BytesIO
from pathlib import Path
from threading import BoundedSemaphore
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, StreamingResponse
from PIL import Image, ImageOps
from pydantic import BaseModel, ConfigDict, Field
import soundfile as sf

from backend.api import recovery
from backend.api.waveform import waveform
from backend.api.webclient import ServiceUnavailable
from backend.api.schemas import (
    BatchTagsRequest,
    BatchTagsResponse,
    ScanJobOut,
    ScanRequest,
    ScanStatusOut,
    TagEditOut,
    TrackOut,
    TrackPage,
)
from backend.api.pcm_stream import RangeNotSatisfiable, iter_bytes, parse_range, pcm_source
from backend.api.state import AppState
from backend.db import ScanBusyError, ScanRootError, batch_edit_tags
from backend.db.models import SORT_COLUMNS, JobStatus, ScanJob, TrackQuery
from backend.dsp import Codec, Verdict

router = APIRouter(prefix="/api")

SortKey = StrEnum("SortKey", {key: key for key in SORT_COLUMNS})

_AUDIO_MIME = {
    ".flac": "audio/flac",
    ".wav": "audio/wav",
    ".wave": "audio/wav",
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".caf": "audio/x-caf",
    ".aif": "audio/aiff",
    ".aiff": "audio/aiff",
    ".aifc": "audio/aiff",
}
_SSE_INTERVAL_S = 0.5
_SSE_KEEPALIVE_S = 15.0


def get_state(request: Request) -> AppState:
    return request.app.state.lossless


State = Annotated[AppState, Depends(get_state)]


# ---------------------------------------------------------------------------
# Scanning
# ---------------------------------------------------------------------------


def _status(state: AppState, job: ScanJob | None) -> ScanStatusOut:
    return ScanStatusOut(
        job=ScanJobOut.model_validate(job.to_dict()) if job else None,
        watching=state.scanner.watched_roots,
    )


@router.post("/scan", status_code=202, response_model=ScanStatusOut)
def start_scan(body: ScanRequest, state: State) -> ScanStatusOut:
    """Queue a background scan. Returns at once; poll ``/api/scan/status``."""
    try:
        job = state.scanner.start_scan(
            body.path, force=body.force, prune=body.prune, watch=body.watch
        )
    except ScanRootError as exc:
        raise HTTPException(400, str(exc)) from exc
    except ScanBusyError as exc:
        raise HTTPException(
            409,
            detail={
                "message": str(exc),
                "job": ScanJobOut.model_validate(exc.job.to_dict()).model_dump(),
            },
        ) from exc
    return _status(state, job)


@router.get("/scan/status", response_model=ScanStatusOut)
async def scan_status(
    state: State,
    job_id: Annotated[int | None, Query(ge=1, description="Default: the latest job")] = None,
    stream: Annotated[bool, Query(description="Server-sent events until the job ends")] = False,
) -> Any:
    """Progress of a scan, by polling or as a server-sent event stream."""

    def current() -> ScanStatusOut:
        return _status(state, state.scanner.get_job(job_id))

    first = await run_in_threadpool(current)
    if job_id is not None and first.job is None:
        raise HTTPException(404, f"scan job {job_id} not found")
    if not stream:
        return first

    async def events() -> Any:
        status, last, quiet = first, None, 0.0
        while True:
            payload = status.model_dump_json()
            if payload != last:
                yield f"data: {payload}\n\n"
                last, quiet = payload, 0.0
            elif quiet >= _SSE_KEEPALIVE_S:
                yield ": keepalive\n\n"
                quiet = 0.0
            if status.job is None or JobStatus(status.job.status).finished:
                return
            await asyncio.sleep(_SSE_INTERVAL_S)
            quiet += _SSE_INTERVAL_S
            status = await run_in_threadpool(current)

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# ---------------------------------------------------------------------------
# Tracks
# ---------------------------------------------------------------------------


@router.get("/library/health")
def library_health(state: State) -> dict[str, Any]:
    """Return tracks missing album artwork and duplicate candidates from the last scan."""
    return state.library.library_health()


@router.get("/tracks", response_model=TrackPage)
def list_tracks(
    state: State,
    sample_rate: Annotated[list[int] | None, Query(max_length=32)] = None,
    bit_depth: Annotated[list[int] | None, Query(max_length=32)] = None,
    codec: Annotated[list[Codec] | None, Query(max_length=8)] = None,
    verdict: Annotated[list[Verdict] | None, Query(max_length=8)] = None,
    dr_min: Annotated[int | None, Query(description="Minimum DR score, inclusive")] = None,
    dr_max: Annotated[int | None, Query(description="Maximum DR score, inclusive")] = None,
    sort: SortKey = SortKey("file_path"),  # type: ignore[call-arg]
    order: Literal["asc", "desc"] = "asc",
    limit: Annotated[int, Query(ge=1, le=1000)] = 100,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> TrackPage:
    """Page through the library. Repeat a filter parameter to accept several values."""
    if dr_min is not None and dr_max is not None and dr_min > dr_max:
        raise HTTPException(422, "dr_min must not exceed dr_max")
    query = TrackQuery(
        sample_rates=sample_rate or (),
        bit_depths=bit_depth or (),
        codecs=[c.value for c in codec or ()],
        verdicts=[v.value for v in verdict or ()],
        dr_min=dr_min,
        dr_max=dr_max,
        sort=sort.value,
        descending=order == "desc",
        limit=limit,
        offset=offset,
    )
    total, rows = state.library.list_tracks(query)
    return TrackPage(
        total=total,
        limit=limit,
        offset=offset,
        items=[TrackOut.model_validate(dict(r)) for r in rows],
    )


@router.patch("/tracks/batch-tags", response_model=BatchTagsResponse)
def batch_tags(body: BatchTagsRequest, state: State) -> BatchTagsResponse:
    """Edit tags on many files. Audio data is never rewritten.

    Each file succeeds or fails on its own; see ``results``.
    """
    results = batch_edit_tags(state.library, body.track_ids, body.tags.to_updates())
    ok = sum(r.ok for r in results)
    return BatchTagsResponse(
        updated=ok,
        failed=len(results) - ok,
        results=[TagEditOut(track_id=r.track_id, ok=r.ok, error=r.error) for r in results],
    )


def _require_track(state: AppState, track_id: int) -> Any:
    row = state.library.get_track(track_id)
    if row is None:
        raise HTTPException(404, f"track {track_id} not found")
    return row


@router.get("/tracks/{track_id}/waveform")
def track_waveform(track_id: int, state: State) -> list[int]:
    path = Path(_require_track(state, track_id)["file_path"])
    if not path.is_file():
        raise HTTPException(404, "audio file is missing from disk")
    try:
        return waveform(path)
    except (sf.SoundFileError, OSError, ValueError, subprocess.SubprocessError) as exc:
        raise HTTPException(422, "Cannot decode waveform for this file.") from exc


class MetadataLookup(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source: Literal["library", "acoustid", "itunes"]
    term: str = Field(default="", max_length=300)


@router.post("/tracks/{track_id}/metadata/lookup")
def lookup_metadata(track_id: int, body: MetadataLookup, state: State) -> list[dict]:
    track = _require_track(state, track_id)
    if body.source == "library":
        return state.library.matching_tags(track_id)
    try:
        if body.source == "itunes":
            if not body.term.strip():
                raise HTTPException(422, "Enter a title or artist.")
            return recovery.search_songs(body.term.strip())
        fingerprint = track["chromaprint"] or state.scanner.chromaprint(track["file_path"])
        if not fingerprint or not track["duration_sec"]:
            raise HTTPException(422, "No fingerprint available. Install fpcalc or search by title.")
        return recovery.identify(fingerprint, track["duration_sec"])
    except ServiceUnavailable as exc:
        raise HTTPException(503, str(exc)) from exc


@router.get("/tracks/{track_id}/report")
def track_report(track_id: int, state: State) -> dict[str, Any]:
    """Full DSP metrics (integrity, loudness, clipping, transcode), without the spectrogram."""
    track = _require_track(state, track_id)
    report = state.library.get_report(track_id)
    if report is None:
        detail = track["error"] or "track has not been analyzed"
        raise HTTPException(404, f"no analysis report for track {track_id}: {detail}")
    return report


@router.get("/tracks/{track_id}/spectrogram")
def track_spectrogram(track_id: int, state: State) -> dict[str, Any]:
    """The stored spectrogram: ``shape``, frequency/time edges, and base64 uint8 ``data``."""
    _require_track(state, track_id)
    spectrogram = state.library.get_spectrogram(track_id)
    if spectrogram is None:
        raise HTTPException(404, f"no spectrogram for track {track_id}")
    return spectrogram


@router.get("/tracks/{track_id}/stream", response_model=None)
def track_stream(track_id: int, state: State, request: Request) -> Response:
    """Serve the audio with HTTP Range support for seeking in the player.

    FLAC is sent as PCM WAV decoded on the fly (see ``backend/api/pcm_stream.py``): WebKit seeks
    FLAC streams only approximately, which desynchronizes lyrics. Other formats are sent as is.
    """
    track = _require_track(state, track_id)
    path = track["file_path"]
    if not os.path.isfile(path):
        raise HTTPException(404, "audio file is missing from disk")
    src = pcm_source(Path(path))
    if src is None:
        media_type = _AUDIO_MIME.get(os.path.splitext(path)[1].lower(), "application/octet-stream")
        return FileResponse(path, media_type=media_type)
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "no-cache"}
    try:
        span = parse_range(request.headers.get("range"), src.size)
    except RangeNotSatisfiable:
        return Response(status_code=416, headers={**headers, "Content-Range": f"bytes */{src.size}"})
    first, last = span if span else (0, src.size - 1)
    headers["Content-Length"] = str(last - first + 1)
    if span:
        headers["Content-Range"] = f"bytes {first}-{last}/{src.size}"
    return StreamingResponse(
        iter_bytes(src, first, last), status_code=206 if span else 200, media_type="audio/wav", headers=headers
    )


# ---------------------------------------------------------------------------
# Albums
# ---------------------------------------------------------------------------


_thumbnail_slots = BoundedSemaphore(2)


def _thumbnail(data: bytes) -> tuple[bytes, str]:
    # Limit concurrent decodes when an entire grid of high-resolution artwork appears.
    with _thumbnail_slots, Image.open(BytesIO(data)) as image:
        image.thumbnail((480, 480))
        thumb = ImageOps.exif_transpose(image)
        out = BytesIO()
        if thumb.has_transparency_data:
            thumb.convert("RGBA").save(out, "PNG")
            return out.getvalue(), "image/png"
        thumb.convert("RGB").save(out, "JPEG", quality=88)
        return out.getvalue(), "image/jpeg"


@router.get("/albums/{album_id}/cover")
def album_cover(album_id: int, state: State, request: Request, thumbnail: bool = False) -> Response:
    """Original artwork for Now Playing, or a shared preview for library views."""
    cover = state.library.get_album_cover(album_id)
    if cover is None:
        raise HTTPException(404, "no cover art")
    data, mime, sha256 = cover
    headers = {
        "ETag": f'"{sha256}-480"' if thumbnail else f'"{sha256}"',
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
    }
    if request.headers.get("if-none-match") == headers["ETag"]:
        return Response(status_code=304, headers=headers)
    if thumbnail:
        try:
            data, mime = _thumbnail(data)
        except (OSError, ValueError, Image.DecompressionBombError) as exc:
            raise HTTPException(422, "Cannot decode album artwork") from exc
    return Response(content=data, media_type=mime, headers=headers)


# ---------------------------------------------------------------------------
# Lyrics
# ---------------------------------------------------------------------------

from backend.db.lyrics import WRITABLE_CONTAINERS, LyricsError, parse_lyrics, read_embedded_lyrics, validate_lyrics_text  # noqa: E402
from backend.db.tagger import FileChangedError, save_lyrics  # noqa: E402
from backend.db.tags import TagError  # noqa: E402
from backend.dsp import DspError, sniff_container  # noqa: E402


class LyricsText(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1, max_length=100_000)


class LyricsSaveIn(LyricsText):
    expected: str | None = None


@router.post("/lyrics/preview")
def preview_lyrics(body: LyricsText) -> dict[str, Any]:
    try:
        return parse_lyrics(validate_lyrics_text(body.text)).to_dict()
    except LyricsError as exc:
        raise HTTPException(422, str(exc)) from exc


class ArtworkUndoIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


def _lyrics_out(track_id: int, path: str) -> dict[str, Any]:
    if not os.path.isfile(path):
        raise HTTPException(404, "audio file is missing from disk")
    try:
        container = sniff_container(Path(path))
        text = read_embedded_lyrics(Path(path))
    except (DspError, OSError, Exception) as exc:  # mutagen raises many types on damaged files
        raise HTTPException(422, f"cannot read lyrics: {exc}") from exc
    return {
        "track_id": track_id,
        "writable": container in WRITABLE_CONTAINERS,
        "container": container.value,
        "lyrics": parse_lyrics(text).to_dict() if text else None,
    }


@router.get("/tracks/{track_id}/lyrics")
def track_lyrics(track_id: int, state: State) -> dict[str, Any]:
    """Lyrics embedded in the file, parsed into timed lines when they are LRC."""
    track = _require_track(state, track_id)
    return _lyrics_out(track_id, track["file_path"])


@router.post("/tracks/{track_id}/lyrics/lookup")
def lookup_lyrics(track_id: int, state: State) -> Any:
    """Search LRCLIB with the track's title, artist, album and duration. Nothing is saved."""
    track = _require_track(state, track_id)
    title, artist = (track["title"] or "").strip(), (track["artist"] or track["album_artist"] or "").strip()
    if not title or not artist:
        raise HTTPException(422, "title and artist tags are required to search for lyrics")
    try:
        r = state.lrclib.lookup(title, artist, track["album"], track["duration_sec"])
    except ServiceUnavailable as exc:
        if exc.retry_after_s is not None:
            return Response(
                content=json.dumps({"detail": f"LRCLIB is busy. Try again in {exc.retry_after_s} s."}),
                status_code=503, media_type="application/json",
                headers={"Retry-After": str(exc.retry_after_s)},
            )
        raise HTTPException(502, f"Couldn't reach LRCLIB: {exc}") from exc
    return {
        "status": r.status,
        "searched_title": title,
        "searched_artist": artist,
        "match": r.match,
        "lyrics": parse_lyrics(r.text).to_dict() if r.text else None,
    }


@router.put("/tracks/{track_id}/lyrics")
def put_lyrics(track_id: int, body: LyricsSaveIn, state: State) -> dict[str, Any]:
    """Write lyrics into the file's tags. Audio data is never rewritten."""
    track = _require_track(state, track_id)
    try:
        save_lyrics(state.library, track_id, body.text, expected=body.expected)
    except (FileNotFoundError, KeyError) as exc:
        raise HTTPException(404, "track or audio file is missing") from exc
    except LyricsError as exc:
        code = 415 if "cannot be saved" in str(exc) else 422
        raise HTTPException(code, str(exc)) from exc
    except FileChangedError as exc:
        raise HTTPException(409, str(exc)) from exc
    except TagError as exc:
        raise HTTPException(500, str(exc)) from exc
    return _lyrics_out(track_id, track["file_path"])


# ---------------------------------------------------------------------------
# Artwork
# ---------------------------------------------------------------------------


@router.post("/tracks/{track_id}/artwork/fetch")
def fetch_artwork(track_id: int, state: State) -> dict[str, Any]:
    """Find and embed artwork for the track's album when it has none."""
    try:
        return state.artwork.fetch_for_track(track_id)
    except KeyError as exc:
        raise HTTPException(404, f"track {track_id} not found") from exc


@router.post("/albums/{album_id}/artwork/undo")
def undo_artwork(album_id: int, body: ArtworkUndoIn, state: State) -> dict[str, Any]:
    """Remove artwork that was added automatically, matched by its SHA-256."""
    try:
        return state.artwork.undo(album_id, body.sha256)
    except KeyError as exc:
        raise HTTPException(404, f"album {album_id} not found") from exc
