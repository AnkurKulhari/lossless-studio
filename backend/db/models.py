"""Row models, enums, and the AnalysisReport <-> column mapping.

``analysis_reports`` stores a flattened ``AnalysisReport``. Its columns are
derived from ``AnalysisReport.to_dict()`` (the single source of truth for
JSON-safe values) and ``analysis_report_dict`` reverses the mapping, so a stored
report serializes to the same dict the engine produced.

This module imports no HTTP framework.
"""
from __future__ import annotations

import base64
import hashlib
import json
import sqlite3
import zlib
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any

import numpy as np

from backend.dsp import AnalysisReport
from backend.dsp.transcode import upsample_explanation


class TrackStatus(StrEnum):
    OK = "ok"
    ERROR = "error"  # permanent for this file version: unsupported or undecodable
    DECODER_UNAVAILABLE = "decoder_unavailable"  # transient: ffmpeg missing; retried every scan


class JobStatus(StrEnum):
    QUEUED = "queued"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"

    @property
    def finished(self) -> bool:
        return self in (JobStatus.COMPLETED, JobStatus.FAILED)


# Logical tag fields shared by every container. Values are ``str`` for text
# fields and ``int`` for numbers; ``None`` means "absent".
TEXT_TAG_FIELDS = ("title", "artist", "album", "album_artist", "genre", "date")
INT_TAG_FIELDS = ("track_number", "track_total", "disc_number", "disc_total")
TAG_FIELDS = TEXT_TAG_FIELDS + INT_TAG_FIELDS

# Image types the API will serve. Anything else is dropped at extraction so a
# crafted tag cannot make the server emit an arbitrary Content-Type.
COVER_MIME_TYPES = frozenset(
    {"image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp"}
)


@dataclass(frozen=True)
class Cover:
    data: bytes
    mime: str

    @property
    def sha256(self) -> str:
        return hashlib.sha256(self.data).hexdigest()


@dataclass(frozen=True)
class TagInfo:
    """Everything read from a file's tag container."""

    fields: Mapping[str, str | int | None]  # keys: TAG_FIELDS
    raw: Mapping[str, Sequence[str]]  # normalized lowercase keys -> text values
    cover: Cover | None = None
    bitrate: int | None = None  # bits per second, from the stream header


@dataclass
class TrackRecord:
    """Input to ``Library.upsert_track``: one file's scan result."""

    file_path: str
    mtime: int  # st_mtime_ns
    file_size: int
    status: TrackStatus
    error: str | None = None
    tags: TagInfo | None = None
    codec: str | None = None
    sample_rate: int | None = None
    bit_depth: int | None = None
    channels: int | None = None
    duration_sec: float | None = None
    bitrate: int | None = None
    chromaprint: str | None = None
    report: AnalysisReport | None = None


@dataclass(frozen=True)
class FileState:
    """What the database knows about a file, for incremental-scan decisions."""

    mtime: int
    file_size: int
    status: TrackStatus

    def is_current(self, mtime: int, file_size: int) -> bool:
        """True when the stored result can be reused for a file with this stat."""
        return (
            self.mtime == mtime
            and self.file_size == file_size
            and self.status != TrackStatus.DECODER_UNAVAILABLE
        )


@dataclass
class ScanCounters:
    discovered: int = 0
    skipped: int = 0
    analyzed: int = 0
    failed: int = 0
    removed: int = 0

    @property
    def processed(self) -> int:
        return self.skipped + self.analyzed + self.failed


@dataclass
class ScanJob:
    id: int
    root_path: str
    status: JobStatus
    force: bool
    prune: bool
    counters: ScanCounters = field(default_factory=ScanCounters)
    message: str | None = None
    created_at: float = 0.0
    started_at: float | None = None
    finished_at: float | None = None

    def to_dict(self) -> dict[str, Any]:
        c = self.counters
        return {
            "id": self.id,
            "root_path": self.root_path,
            "status": self.status.value,
            "force": self.force,
            "prune": self.prune,
            "discovered": c.discovered,
            "processed": c.processed,
            "skipped": c.skipped,
            "analyzed": c.analyzed,
            "failed": c.failed,
            "removed": c.removed,
            "message": self.message,
            "created_at": self.created_at,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
        }

    @classmethod
    def from_row(cls, row: sqlite3.Row) -> ScanJob:
        return cls(
            id=row["id"],
            root_path=row["root_path"],
            status=JobStatus(row["status"]),
            force=bool(row["force"]),
            prune=bool(row["prune"]),
            counters=ScanCounters(
                discovered=row["discovered"],
                skipped=row["skipped"],
                analyzed=row["analyzed"],
                failed=row["failed"],
                removed=row["removed"],
            ),
            message=row["message"],
            created_at=row["created_at"],
            started_at=row["started_at"],
            finished_at=row["finished_at"],
        )


# ---------------------------------------------------------------------------
# Track list queries
# ---------------------------------------------------------------------------

# sort key -> (SQL expression used for ordering, expression tested for NULL).
# Keys are the only values ever interpolated into SQL, and they come from this
# fixed table, never from the caller.
SORT_COLUMNS: dict[str, tuple[str, str]] = {
    "title": ("t.title COLLATE NOCASE", "t.title"),
    "artist": ("t.artist COLLATE NOCASE", "t.artist"),
    "album": ("t.album COLLATE NOCASE", "t.album"),
    "album_artist": ("t.album_artist COLLATE NOCASE", "t.album_artist"),
    "genre": ("t.genre COLLATE NOCASE", "t.genre"),
    "year": ("t.year", "t.year"),
    "track_number": ("t.track_number", "t.track_number"),
    "file_path": ("t.file_path COLLATE NOCASE", "t.file_path"),
    "duration_sec": ("t.duration_sec", "t.duration_sec"),
    "sample_rate": ("t.sample_rate", "t.sample_rate"),
    "bit_depth": ("t.bit_depth", "t.bit_depth"),
    "codec": ("t.codec", "t.codec"),
    "bitrate": ("t.bitrate", "t.bitrate"),
    "file_size": ("t.file_size", "t.file_size"),
    "scanned_at": ("t.scanned_at", "t.scanned_at"),
    "dr_score": ("r.dr_score", "r.dr_score"),
    "integrated_lufs": ("r.integrated_lufs", "r.integrated_lufs"),
    "true_peak_dbtp": ("r.true_peak_dbtp", "r.true_peak_dbtp"),
    "verdict": ("r.transcode_verdict", "r.transcode_verdict"),
}


@dataclass
class TrackQuery:
    sample_rates: Sequence[int] = ()
    bit_depths: Sequence[int] = ()
    codecs: Sequence[str] = ()
    verdicts: Sequence[str] = ()
    dr_min: int | None = None
    dr_max: int | None = None
    sort: str = "file_path"
    descending: bool = False
    limit: int = 100
    offset: int = 0

    def __post_init__(self) -> None:
        if self.sort not in SORT_COLUMNS:
            raise ValueError(f"unknown sort key {self.sort!r}")
        if self.limit < 0 or self.offset < 0:
            raise ValueError("limit and offset must be non-negative")


# ---------------------------------------------------------------------------
# AnalysisReport <-> analysis_reports columns
# ---------------------------------------------------------------------------

# Columns of analysis_reports after ``track_id``, in INSERT order.
REPORT_COLUMNS: tuple[str, ...] = (
    "analyzed_at",
    # metadata (the rest of AudioMetadata lives on ``tracks``)
    "container",
    "sample_format",
    "frames",
    "flac_md5",
    "metadata_warnings",
    # integrity.md5
    "md5_status",
    "md5_stored_hex",
    "md5_computed_hex",
    # integrity.bit_depth
    "bitdepth_status",
    "bitdepth_container_bits",
    "bitdepth_effective_bits",
    "bitdepth_padded_bits",
    "bitdepth_is_zero_padded",
    # loudness
    "integrated_lufs",
    "loudness_range_lu",
    "true_peak_dbtp",
    "sample_peak_dbfs",
    "dr_score",
    "dr_channels",
    "crest_factor_db",
    "clip_min_run_length",
    "clipped_samples",
    "clip_events",
    "clip_longest_run",
    # transcode
    "transcode_verdict",
    "transcode_cutoff_hz",
    "transcode_confidence",
    "transcode_nyquist_hz",
    "transcode_agreement",
    "transcode_segments",
    # spectrogram (all NULL when it was not computed)
    "spec_rows",
    "spec_cols",
    "spec_floor_db",
    "spec_sample_rate",
    "spec_n_fft",
    "spec_freq_edges",
    "spec_time_edges",
    "spec_data",
)

_ZLIB_LEVEL = 6


def _pack_floats(values: Sequence[float]) -> bytes:
    return np.asarray(values, dtype="<f8").tobytes()


def _unpack_floats(blob: bytes) -> list[float]:
    return [float(v) for v in np.frombuffer(blob, dtype="<f8")]


def report_to_columns(report: AnalysisReport, analyzed_at: float) -> dict[str, Any]:
    """Flatten ``report`` into a ``{column: value}`` dict for ``analysis_reports``."""
    d = report.to_dict()
    meta, integ, loud, tc = d["metadata"], d["integrity"], d["loudness"], d["transcode"]
    md5, bd, clip = integ["md5"], integ["bit_depth"], loud["clipping"]
    cols: dict[str, Any] = {
        "analyzed_at": analyzed_at,
        "container": meta["container"],
        "sample_format": meta["sample_format"],
        "frames": meta["frames"],
        "flac_md5": meta["flac_md5"],
        "metadata_warnings": json.dumps(meta["warnings"]),
        "md5_status": md5["status"],
        "md5_stored_hex": md5["stored_md5_hex"],
        "md5_computed_hex": md5["computed_md5_hex"],
        "bitdepth_status": bd["status"],
        "bitdepth_container_bits": bd["container_bits"],
        "bitdepth_effective_bits": bd["effective_bits"],
        "bitdepth_padded_bits": bd["padded_bits"],
        "bitdepth_is_zero_padded": int(bd["is_zero_padded"]),
        "integrated_lufs": loud["integrated_lufs"],
        "loudness_range_lu": loud["loudness_range_lu"],
        "true_peak_dbtp": loud["true_peak_dbtp"],
        "sample_peak_dbfs": loud["sample_peak_dbfs"],
        "dr_score": loud["dr_score"],
        "dr_channels": json.dumps(loud["dr_channels"]),
        "crest_factor_db": loud["crest_factor_db"],
        "clip_min_run_length": clip["min_run_length"],
        "clipped_samples": clip["clipped_samples"],
        "clip_events": clip["clip_events"],
        "clip_longest_run": clip["longest_run"],
        "transcode_verdict": tc["verdict"],
        "transcode_cutoff_hz": tc["cutoff_hz"],
        "transcode_confidence": tc["confidence"],
        "transcode_nyquist_hz": tc["nyquist_hz"],
        "transcode_agreement": tc["agreement"],
        "transcode_segments": json.dumps(tc["segments"]),
    }
    spec = d["spectrogram"]
    if spec is None:
        cols.update(dict.fromkeys(c for c in REPORT_COLUMNS if c.startswith("spec_")))
    else:
        rows, ncols = spec["shape"]
        cols.update(
            spec_rows=rows,
            spec_cols=ncols,
            spec_floor_db=spec["floor_db"],
            spec_sample_rate=spec["sample_rate"],
            spec_n_fft=spec["n_fft"],
            spec_freq_edges=_pack_floats(spec["freq_edges_hz"]),
            spec_time_edges=_pack_floats(spec["time_edges_s"]),
            spec_data=zlib.compress(base64.b64decode(spec["data"]), _ZLIB_LEVEL),
        )
    return cols


def spectrogram_dict(report_row: sqlite3.Row) -> dict[str, Any] | None:
    """Rebuild ``SpectrogramData.to_dict()`` from a stored row, or ``None``."""
    if report_row["spec_data"] is None:
        return None
    pixels = zlib.decompress(report_row["spec_data"])
    return {
        "shape": [report_row["spec_rows"], report_row["spec_cols"]],
        "freq_edges_hz": _unpack_floats(report_row["spec_freq_edges"]),
        "time_edges_s": _unpack_floats(report_row["spec_time_edges"]),
        "floor_db": report_row["spec_floor_db"],
        "sample_rate": report_row["spec_sample_rate"],
        "n_fft": report_row["spec_n_fft"],
        "data": base64.b64encode(pixels).decode("ascii"),
    }


def analysis_report_dict(
    track_row: sqlite3.Row, report_row: sqlite3.Row, *, include_spectrogram: bool = False
) -> dict[str, Any]:
    """Rebuild the ``AnalysisReport.to_dict()`` shape from stored rows.

    ``report_row`` may omit the ``spec_*`` blob columns when
    ``include_spectrogram`` is false; ``spectrogram`` is then ``None``.
    """
    r = report_row
    return {
        "metadata": {
            "path": track_row["file_path"],
            "container": r["container"],
            "codec": track_row["codec"],
            "sample_rate": track_row["sample_rate"],
            "channels": track_row["channels"],
            "bits_per_sample": track_row["bit_depth"],
            "sample_format": r["sample_format"],
            "frames": r["frames"],
            "duration_s": track_row["duration_sec"],
            "file_size_bytes": track_row["file_size"],
            "flac_md5": r["flac_md5"],
            "tags": json.loads(track_row["tags_json"]),
            "warnings": json.loads(r["metadata_warnings"]),
        },
        "integrity": {
            "md5": {
                "status": r["md5_status"],
                "stored_md5_hex": r["md5_stored_hex"],
                "computed_md5_hex": r["md5_computed_hex"],
            },
            "bit_depth": {
                "status": r["bitdepth_status"],
                "container_bits": r["bitdepth_container_bits"],
                "effective_bits": r["bitdepth_effective_bits"],
                "padded_bits": r["bitdepth_padded_bits"],
                "is_zero_padded": bool(r["bitdepth_is_zero_padded"]),
            },
        },
        "loudness": {
            "integrated_lufs": r["integrated_lufs"],
            "loudness_range_lu": r["loudness_range_lu"],
            "true_peak_dbtp": r["true_peak_dbtp"],
            "sample_peak_dbfs": r["sample_peak_dbfs"],
            "dr_score": r["dr_score"],
            "dr_channels": json.loads(r["dr_channels"]),
            "crest_factor_db": r["crest_factor_db"],
            "clipping": {
                "min_run_length": r["clip_min_run_length"],
                "clipped_samples": r["clipped_samples"],
                "clip_events": r["clip_events"],
                "longest_run": r["clip_longest_run"],
            },
        },
        "transcode": {
            "verdict": r["transcode_verdict"],
            "cutoff_hz": r["transcode_cutoff_hz"],
            "confidence": r["transcode_confidence"],
            "nyquist_hz": r["transcode_nyquist_hz"],
            "agreement": r["transcode_agreement"],
            "segments": json.loads(r["transcode_segments"]),
            "explanation": upsample_explanation(
                r["transcode_verdict"], r["transcode_cutoff_hz"], r["transcode_nyquist_hz"]
            ),
        },
        "spectrogram": spectrogram_dict(r) if include_spectrogram else None,
    }
