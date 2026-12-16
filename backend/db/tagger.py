"""Batch tag editing that cannot damage the audio.

Each file is edited as a copy next to the original. The copy is checked before
it replaces the original with an atomic ``os.replace``:

* the audio payload digest is identical (FLAC frames, WAV ``data``, MP4 ``mdat``),
* the stream properties are identical,
* every tag field reads back as intended, and untouched fields are unchanged.

Any failure removes the copy and leaves the original file as it was. After a
successful edit the database row is updated in place, so the next scan treats
the file as unchanged and does not re-analyze it.
"""
from __future__ import annotations

import logging
import os
import shutil
import threading
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from backend.db.library import Library
from backend.db.models import TAG_FIELDS, TagInfo
from backend.db.tags import (
    TagError,
    audio_payload_digest,
    read_tag_info,
    validate_updates,
    write_tags_in_place,
)
from backend.dsp import AudioMetadata, DspError, read_metadata

log = logging.getLogger(__name__)

# One tag edit at a time: edits are I/O bound, and serializing them rules out
# two requests rewriting the same file.
_edit_lock = threading.Lock()


@dataclass(frozen=True)
class TagEditResult:
    track_id: int
    ok: bool
    error: str | None = None


def batch_edit_tags(
    library: Library, track_ids: Sequence[int], updates: dict[str, str | int | None]
) -> list[TagEditResult]:
    """Apply ``updates`` to each track's file. One result per distinct id, in order.

    ``updates`` maps field names to new values; ``None`` removes the tag. A
    failure on one track does not stop the others.
    """
    validate_updates(updates)
    ids = list(dict.fromkeys(track_ids))
    tracks = library.get_tracks(ids)
    results: list[TagEditResult] = []
    for track_id in ids:
        row = tracks.get(track_id)
        if row is None:
            results.append(TagEditResult(track_id, False, "track not found"))
            continue
        try:
            _edit_one(library, track_id, row["file_path"], row["mtime"], row["file_size"], updates)
            results.append(TagEditResult(track_id, True))
        except TagError as exc:
            results.append(TagEditResult(track_id, False, str(exc)))
        except Exception:
            log.exception("unexpected error editing tags of track %s", track_id)
            results.append(TagEditResult(track_id, False, "unexpected error; see server log"))
    return results


def _edit_one(
    library: Library,
    track_id: int,
    file_path: str,
    indexed_mtime: int,
    indexed_size: int,
    updates: dict[str, str | int | None],
) -> None:
    path = Path(file_path)
    with _edit_lock:
        try:
            st = path.stat()
        except OSError as exc:
            raise TagError(f"file is not accessible: {exc.strerror or exc}") from exc
        if (st.st_mtime_ns, st.st_size) != (indexed_mtime, indexed_size):
            # The stored analysis describes a different version of the file.
            raise TagError("file changed on disk since it was scanned; rescan before editing")

        try:
            before_meta = read_metadata(path)
        except DspError as exc:
            raise TagError(f"cannot read file: {exc}") from exc
        before = read_tag_info(path, before_meta)
        before_digest = audio_payload_digest(path)

        scratch = path.with_name(f".lstudio-{uuid.uuid4().hex}.tmp")  # hidden: scans skip it
        try:
            try:
                shutil.copy2(path, scratch)
            except OSError as exc:
                raise TagError(f"could not create working copy: {exc.strerror or exc}") from exc
            write_tags_in_place(scratch, updates, before.fields)
            after = _verify(scratch, before_meta, before.fields, before_digest, updates)
            try:
                os.replace(scratch, path)
            except OSError as exc:
                raise TagError(f"could not replace file: {exc.strerror or exc}") from exc
        finally:
            scratch.unlink(missing_ok=True)

        new_st = path.stat()
        try:
            library.update_track_tags(track_id, new_st.st_mtime_ns, new_st.st_size, after)
        except Exception as exc:
            # The file is already updated; a rescan reconciles the database.
            log.exception("tags written but database update failed for %s", path)
            raise TagError("tags were written, but the database update failed; rescan") from exc


def _stream_identity(meta: AudioMetadata) -> tuple[object, ...]:
    return (meta.container, meta.codec, meta.sample_rate, meta.channels, meta.bits_per_sample, meta.frames)


def _verify(
    scratch: Path,
    before_meta: AudioMetadata,
    before_fields: Mapping[str, str | int | None],
    before_digest: str,
    updates: Mapping[str, str | int | None],
) -> TagInfo:
    """Check the edited copy; return its ``TagInfo`` or raise ``TagError``."""
    if audio_payload_digest(scratch) != before_digest:
        raise TagError("audio data would have changed; the original was left untouched")
    try:
        meta = read_metadata(scratch)
    except DspError as exc:
        raise TagError(f"edited copy is unreadable ({exc}); the original was left untouched") from exc
    if _stream_identity(meta) != _stream_identity(before_meta):
        raise TagError("stream properties would have changed; the original was left untouched")
    after = read_tag_info(scratch, meta)
    for name in TAG_FIELDS:
        expected = updates[name] if name in updates else before_fields[name]
        if after.fields[name] != expected:
            raise TagError(
                f"{name} did not read back as written "
                f"(expected {expected!r}, got {after.fields[name]!r}); "
                "the original was left untouched"
            )
    return after
