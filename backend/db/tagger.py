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
import stat
import threading
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from backend.db.library import Library
from backend.db.lyrics import read_embedded_lyrics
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


class FileChangedError(TagError):
    """The file changed on disk since it was scanned."""


def _edit_one(
    library: Library,
    track_id: int,
    file_path: str,
    indexed_mtime: int,
    indexed_size: int,
    updates: dict[str, str | int | None],
    write: Callable[[Path], None] | None = None,
    check: Callable[[Path, Path], None] | None = None,
    added_cover: str | None = None,
) -> None:
    """Edit one file safely. ``write`` replaces the tag-field writer and
    ``check(original, scratch)`` adds verification on the edited copy."""
    path = Path(file_path)
    with _edit_lock:
        try:
            st = path.lstat()
        except OSError as exc:
            raise TagError(f"file is not accessible: {exc.strerror or exc}") from exc
        if stat.S_ISLNK(st.st_mode):
            raise TagError("cannot edit a symbolic link; scan and edit the original file")
        if (st.st_mtime_ns, st.st_size) != (indexed_mtime, indexed_size):
            # The stored analysis describes a different version of the file.
            raise FileChangedError("file changed on disk since it was scanned; rescan before editing")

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
            if write is None:
                write_tags_in_place(scratch, updates, before.fields)
            else:
                write(scratch)
            after = _verify(scratch, before_meta, before.fields, before_digest, updates)
            if check is not None:
                check(path, scratch)
            try:
                current = path.lstat()
                if (not os.path.samestat(st, current) or st.st_size != current.st_size
                        or st.st_mtime_ns != current.st_mtime_ns or st.st_ctime_ns != current.st_ctime_ns):
                    raise FileChangedError("file changed during editing; rescan before editing")
                os.replace(scratch, path)
            except OSError as exc:
                raise TagError(f"could not replace file: {exc.strerror or exc}") from exc
        finally:
            scratch.unlink(missing_ok=True)

        new_st = path.stat()
        try:
            library.update_track_tags(track_id, new_st.st_mtime_ns, new_st.st_size, after, added_cover)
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


# ---------------------------------------------------------------------------
# Lyrics and artwork (same copy, verify, replace path as tag edits)
# ---------------------------------------------------------------------------


def _row(library: Library, track_id: int):
    row = library.get_track(track_id)
    if row is None:
        raise KeyError(track_id)
    return row


def save_lyrics(library: Library, track_id: int, text: str, *, expected: str | None = None) -> str:
    """Write ``text`` as the track's embedded lyrics. Returns the normalized text.

    Raises ``KeyError``, ``LyricsError``, ``FileChangedError`` and ``TagError``.
    """
    from backend.db.lyrics import WRITABLE_CONTAINERS, LyricsError, validate_lyrics_text, write_lyrics_in_place
    from backend.db.tags import embedded_picture_hashes
    from backend.dsp import sniff_container

    text = validate_lyrics_text(text)
    row = _row(library, track_id)
    path = Path(row["file_path"])
    container = sniff_container(path)
    if container not in WRITABLE_CONTAINERS:
        raise LyricsError(f"lyrics cannot be saved into {container.value} files")

    def check(original: Path, scratch: Path) -> None:
        if expected is not None and (read_embedded_lyrics(original) or "") != expected:
            raise FileChangedError("Lyrics changed since you opened the editor. Reload before saving.")
        if embedded_picture_hashes(scratch) != embedded_picture_hashes(original):
            raise TagError("embedded pictures would have changed; the original was left untouched")
        if read_embedded_lyrics(scratch) != text:
            raise TagError("lyrics did not read back as written; the original was left untouched")

    _edit_one(library, track_id, row["file_path"], row["mtime"], row["file_size"], {},
              write=lambda p: write_lyrics_in_place(p, text), check=check)
    return text


def embed_album_cover(library: Library, track_ids: Sequence[int], cover) -> list[TagEditResult]:
    """Embed ``cover`` as the front cover into each track that has no picture."""
    from backend.db.tags import embed_front_cover_in_place, embedded_picture_hashes

    results: list[TagEditResult] = []
    for track_id in track_ids:
        try:
            row = _row(library, track_id)

            def check(original: Path, scratch: Path) -> None:
                if embedded_picture_hashes(original) or embedded_picture_hashes(scratch) != [cover.sha256]:
                    raise TagError("artwork did not read back as written; the original was left untouched")
                if read_embedded_lyrics(scratch) != read_embedded_lyrics(original):
                    raise TagError("lyrics would have changed; the original was left untouched")

            _edit_one(library, track_id, row["file_path"], row["mtime"], row["file_size"], {},
                      write=lambda p: embed_front_cover_in_place(p, cover), check=check, added_cover=cover.sha256)
            results.append(TagEditResult(track_id, True))
        except TagError as exc:
            results.append(TagEditResult(track_id, False, str(exc)))
        except Exception:
            log.exception("unexpected error embedding artwork into track %s", track_id)
            results.append(TagEditResult(track_id, False, "unexpected error; see server log"))
    return results


def remove_album_cover(library: Library, track_ids: Sequence[int], sha256: str) -> tuple[int, int, list[TagEditResult]]:
    """Remove only artwork added by this app. Returns ``(removed, skipped, failures)``."""
    from backend.db.tags import embedded_picture_hashes, remove_pictures_in_place

    removed = skipped = 0
    failures: list[TagEditResult] = []
    for track_id in track_ids:
        try:
            row = _row(library, track_id)
            if row["auto_cover_sha256"] != sha256:
                skipped += 1
                continue
            if embedded_picture_hashes(Path(row["file_path"])) != [sha256]:
                skipped += 1
                continue

            def check(original: Path, scratch: Path) -> None:
                if embedded_picture_hashes(scratch):
                    raise TagError("artwork was not removed cleanly; the original was left untouched")
                if read_embedded_lyrics(scratch) != read_embedded_lyrics(original):
                    raise TagError("lyrics would have changed; the original was left untouched")

            _edit_one(library, track_id, row["file_path"], row["mtime"], row["file_size"], {},
                      write=lambda p: remove_pictures_in_place(p, sha256), check=check)
            removed += 1
        except TagError as exc:
            failures.append(TagEditResult(track_id, False, str(exc)))
        except Exception:
            log.exception("unexpected error removing artwork from track %s", track_id)
            failures.append(TagEditResult(track_id, False, "unexpected error; see server log"))
    return removed, skipped, failures
