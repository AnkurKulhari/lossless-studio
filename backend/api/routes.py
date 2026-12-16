"""HTTP endpoints for scanning, browsing, analysis reports, tagging and streaming."""
from __future__ import annotations

import asyncio
import json
import os
from enum import StrEnum
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, StreamingResponse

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


@router.get("/tracks/{track_id}/stream")
def track_stream(track_id: int, state: State) -> FileResponse:
    """Serve the audio file with HTTP Range support for seeking in the player."""
    track = _require_track(state, track_id)
    path = track["file_path"]
    if not os.path.isfile(path):
        raise HTTPException(404, "audio file is missing from disk")
    media_type = _AUDIO_MIME.get(os.path.splitext(path)[1].lower(), "application/octet-stream")
    return FileResponse(path, media_type=media_type)


# ---------------------------------------------------------------------------
# Albums
# ---------------------------------------------------------------------------


@router.get("/albums/{album_id}/cover")
def album_cover(album_id: int, state: State, request: Request) -> Response:
    """Embedded cover art, as extracted during the scan."""
    cover = state.library.get_album_cover(album_id)
    if cover is None:
        raise HTTPException(404, "no cover art")
    data, mime, sha256 = cover
    headers = {
        "ETag": f'"{sha256}"',
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
    }
    if request.headers.get("if-none-match") == headers["ETag"]:
        return Response(status_code=304, headers=headers)
    return Response(content=data, media_type=mime, headers=headers)
