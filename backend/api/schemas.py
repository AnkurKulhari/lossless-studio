"""Pydantic request and response models."""
from __future__ import annotations

from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

# ---------------------------------------------------------------------------
# Scanning
# ---------------------------------------------------------------------------


class ScanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    path: str = Field(min_length=1, max_length=4096, description="Folder to index")
    force: bool = Field(False, description="Re-analyze files even when unchanged")
    prune: bool = Field(True, description="Remove indexed files that no longer exist")
    watch: bool = Field(False, description="Keep the folder indexed with a file watcher")


class ScanJobOut(BaseModel):
    id: int
    root_path: str
    status: str
    force: bool
    prune: bool
    discovered: int
    processed: int
    skipped: int
    analyzed: int
    failed: int
    removed: int
    message: str | None
    created_at: float
    started_at: float | None
    finished_at: float | None


class ScanStatusOut(BaseModel):
    job: ScanJobOut | None
    watching: list[str]


# ---------------------------------------------------------------------------
# Tracks
# ---------------------------------------------------------------------------


class TrackOut(BaseModel):
    id: int
    file_path: str
    status: str
    error: str | None
    scanned_at: float
    album_id: int | None
    title: str | None
    artist: str | None
    album_artist: str | None
    album: str | None
    genre: str | None
    date: str | None
    year: int | None
    track_number: int | None
    track_total: int | None
    disc_number: int | None
    disc_total: int | None
    codec: str | None
    sample_rate: int | None
    bit_depth: int | None
    channels: int | None
    duration_sec: float | None
    bitrate: int | None
    file_size: int
    dr_score: int | None
    integrated_lufs: float | None
    true_peak_dbtp: float | None
    transcode_verdict: str | None
    transcode_confidence: float | None
    transcode_cutoff_hz: float | None
    md5_status: str | None
    clipped_samples: int | None


class TrackPage(BaseModel):
    total: int
    limit: int
    offset: int
    items: list[TrackOut]


# ---------------------------------------------------------------------------
# Batch tag editing
# ---------------------------------------------------------------------------

_Text = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=1000, pattern=r"^[^\x00\r\n]+$"
    ),
]
_Date = Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^\d{4}(-\d{2}){0,2}$")]
_Number = Annotated[int, Field(ge=1, le=9999)]


class TagUpdate(BaseModel):
    """Fields to change. A field that is absent is left alone; ``null`` removes the tag."""

    model_config = ConfigDict(extra="forbid")

    title: _Text | None = None
    artist: _Text | None = None
    album: _Text | None = None
    album_artist: _Text | None = None
    genre: _Text | None = None
    date: _Date | None = Field(None, description="YYYY, YYYY-MM or YYYY-MM-DD")
    track_number: _Number | None = None
    track_total: _Number | None = None
    disc_number: _Number | None = None
    disc_total: _Number | None = None

    @model_validator(mode="after")
    def _not_empty(self) -> TagUpdate:
        if not self.model_fields_set:
            raise ValueError("at least one tag field is required")
        return self

    def to_updates(self) -> dict[str, str | int | None]:
        return self.model_dump(exclude_unset=True)


class BatchTagsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    track_ids: list[Annotated[int, Field(ge=1)]] = Field(min_length=1, max_length=1000)
    tags: TagUpdate


class TagEditOut(BaseModel):
    track_id: int
    ok: bool
    error: str | None


class BatchTagsResponse(BaseModel):
    updated: int
    failed: int
    results: list[TagEditOut]
