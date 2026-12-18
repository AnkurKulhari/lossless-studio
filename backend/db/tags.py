"""Tag and cover-art reading and writing with mutagen.

Reading builds a ``TagInfo`` from the DSP reader's normalized tags plus cover
art and bitrate from the stream header. Writing edits only the tag container
(Vorbis comments, ID3, MP4 atoms). ``audio_payload_digest`` hashes the audio
payload of a file so callers can prove an edit left the PCM frames untouched.

This module never decodes audio.
"""
from __future__ import annotations

import hashlib
import logging
import re
import struct
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, BinaryIO

from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, TALB, TCON, TDRC, TIT2, TPE1, TPE2, TRCK, TPOS, Encoding
from mutagen.mp4 import MP4, MP4Cover
from mutagen.wave import WAVE

from backend.db.models import (
    INT_TAG_FIELDS,
    TAG_FIELDS,
    Cover,
    TagInfo,
)
from backend.dsp import AudioMetadata, Container, sniff_container

log = logging.getLogger(__name__)

MAX_COVER_BYTES = 16 * 1024 * 1024
_HASH_BLOCK = 1 << 20

Updates = Mapping[str, "str | int | None"]  # field -> new value; None removes the tag


class TagError(Exception):
    """A tag could not be read or written; the file was not modified."""


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------

# Normalized (lowercase) tag keys per logical field, across Vorbis, ID3 and MP4.
_TEXT_KEYS: dict[str, tuple[str, ...]] = {
    "title": ("title", "tit2", "\xa9nam"),
    "artist": ("artist", "tpe1", "\xa9art"),
    "album": ("album", "talb", "\xa9alb"),
    "album_artist": ("albumartist", "album artist", "tpe2", "aart"),
    "genre": ("genre", "tcon", "\xa9gen"),
    "date": ("date", "year", "tdrc", "\xa9day"),
}
_NUMBER_KEYS = {
    "track": ("tracknumber", "track", "trck", "trkn"),
    "disc": ("discnumber", "disc", "tpos", "disk"),
}
_TOTAL_KEYS = {
    "track": ("tracktotal", "totaltracks"),
    "disc": ("disctotal", "totaldiscs"),
}
_NUM_RE = re.compile(r"^\s*(\d+)\s*(?:/\s*(\d+))?\s*$")


def _first_values(raw: Mapping[str, Any], keys: tuple[str, ...]) -> list[str]:
    for key in keys:
        values = [v.strip() for v in raw.get(key, ()) if v and v.strip()]
        if values:
            return values
    return []


def _parse_number(raw: Mapping[str, Any], kind: str) -> tuple[int | None, int | None]:
    """``(number, total)`` from ``"3"``, ``"3/12"`` or a separate total tag."""
    number = total = None
    values = _first_values(raw, _NUMBER_KEYS[kind])
    if values and (m := _NUM_RE.match(values[0])):
        number = int(m.group(1)) or None  # 0 means "unset" in MP4 and ID3
        total = int(m.group(2)) if m.group(2) else None
    if total is None:
        values = _first_values(raw, _TOTAL_KEYS[kind])
        if values and (m := _NUM_RE.match(values[0])):
            total = int(m.group(1))
    return number, (total or None)


def logical_fields(raw: Mapping[str, Any]) -> dict[str, str | int | None]:
    """Map normalized container tags to the logical fields in ``TAG_FIELDS``."""
    fields: dict[str, str | int | None] = {}
    for name, keys in _TEXT_KEYS.items():
        values = _first_values(raw, keys)
        fields[name] = "; ".join(values) if values else None
    for kind in ("track", "disc"):
        fields[f"{kind}_number"], fields[f"{kind}_total"] = _parse_number(raw, kind)
    return fields


def sniff_image_mime(data: bytes) -> str | None:
    """MIME type from magic bytes. Declared types in tags are not trusted."""
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:2] == b"BM":
        return "image/bmp"
    return None


def _make_cover(data: bytes) -> Cover | None:
    if not data or len(data) > MAX_COVER_BYTES:
        return None
    mime = sniff_image_mime(data)
    return Cover(bytes(data), mime) if mime else None


_FRONT_COVER = 3  # ID3 / FLAC picture type "Cover (front)"


def _flac_cover(audio: FLAC) -> Cover | None:
    pics = sorted(audio.pictures, key=lambda p: p.type != _FRONT_COVER)
    return _make_cover(pics[0].data) if pics else None


def _wave_cover(audio: WAVE) -> Cover | None:
    if audio.tags is None:
        return None
    pics: list[APIC] = sorted(audio.tags.getall("APIC"), key=lambda p: p.type != _FRONT_COVER)
    return _make_cover(pics[0].data) if pics else None


def _mp4_cover(audio: MP4) -> Cover | None:
    covers = audio.tags.get("covr") if audio.tags else None
    return _make_cover(bytes(covers[0])) if covers else None


_OPENERS: dict[Container, tuple[Callable[[str], Any], Callable[[Any], Cover | None]]] = {
    Container.FLAC: (FLAC, _flac_cover),
    Container.WAV: (WAVE, _wave_cover),
    Container.MP4: (MP4, _mp4_cover),
}


def read_tag_info(path: Path, meta: AudioMetadata) -> TagInfo:
    """Tags, cover art, and bitrate for ``path``.

    ``meta`` is the result of ``read_metadata(path)``; its normalized tags are
    reused so the file's tags are parsed once. Cover art and bitrate are best
    effort: a failure there yields ``None`` rather than an error.
    """
    cover: Cover | None = None
    bitrate: int | None = None
    opener = _OPENERS.get(meta.container)
    if opener is not None:
        open_file, extract_cover = opener
        try:
            audio = open_file(str(path))
            cover = extract_cover(audio)
            bitrate = int(getattr(audio.info, "bitrate", 0) or 0) or None
        except Exception as exc:  # mutagen raises many types on damaged files
            log.debug("cover/bitrate unavailable for %s: %s", path, exc)
    if bitrate is None and meta.duration_s > 0 and meta.file_size_bytes:
        bitrate = round(meta.file_size_bytes * 8 / meta.duration_s)
    return TagInfo(
        fields=logical_fields(meta.tags),
        raw={k: list(v) for k, v in meta.tags.items()},
        cover=cover,
        bitrate=bitrate,
    )


# ---------------------------------------------------------------------------
# Audio payload digest
# ---------------------------------------------------------------------------


def _hash_range(f: BinaryIO, digest: Any, start: int, end: int) -> None:
    f.seek(start)
    remaining = end - start
    while remaining > 0:
        block = f.read(min(_HASH_BLOCK, remaining))
        if not block:
            break
        digest.update(block)
        remaining -= len(block)


def _id3v2_length(f: BinaryIO) -> int:
    """Byte length of a leading ID3v2 tag, or 0."""
    f.seek(0)
    head = f.read(10)
    if len(head) < 10 or head[:3] != b"ID3" or any(b & 0x80 for b in head[6:10]):
        return 0
    size = (head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]
    return 10 + size + (10 if head[5] & 0x10 else 0)


def _flac_payload(f: BinaryIO, size: int, digest: Any) -> None:
    pos = _id3v2_length(f)
    f.seek(pos)
    if f.read(4) != b"fLaC":
        raise TagError("not a FLAC stream")
    pos += 4
    first = True
    while True:
        f.seek(pos)
        header = f.read(4)
        if len(header) < 4:
            raise TagError("truncated FLAC metadata")
        last = bool(header[0] & 0x80)
        length = int.from_bytes(header[1:4], "big")
        if first:  # STREAMINFO: sample count, MD5 and format of the PCM
            _hash_range(f, digest, pos + 4, pos + 4 + length)
            first = False
        pos += 4 + length
        if last:
            break
    _hash_range(f, digest, pos, size)  # every audio frame to end of file


def _wav_payload(f: BinaryIO, size: int, digest: Any) -> None:
    f.seek(0)
    head = f.read(12)
    if len(head) < 12 or head[8:12] != b"WAVE":
        raise TagError("not a RIFF/WAVE stream")
    pos = 12
    while pos + 8 <= size:
        f.seek(pos)
        chunk_id, chunk_size = struct.unpack("<4sI", f.read(8))
        body = pos + 8
        end = min(body + chunk_size, size)
        if chunk_id in (b"fmt ", b"data"):
            digest.update(chunk_id)
            _hash_range(f, digest, body, end)
        pos = body + chunk_size + (chunk_size & 1)  # chunks are word-aligned


def _mp4_payload(f: BinaryIO, size: int, digest: Any) -> None:
    pos = 0
    while pos + 8 <= size:
        f.seek(pos)
        atom_size, atom_type = struct.unpack(">I4s", f.read(8))
        header = 8
        if atom_size == 1:
            atom_size = struct.unpack(">Q", f.read(8))[0]
            header = 16
        elif atom_size == 0:  # extends to end of file
            atom_size = size - pos
        if atom_size < header:
            raise TagError("corrupt MP4 atom size")
        if atom_type == b"mdat":
            _hash_range(f, digest, pos + header, min(pos + atom_size, size))
        pos += atom_size


_PAYLOADS: dict[Container, Callable[[BinaryIO, int, Any], None]] = {
    Container.FLAC: _flac_payload,
    Container.WAV: _wav_payload,
    Container.MP4: _mp4_payload,
}


def audio_payload_digest(path: Path) -> str:
    """SHA-256 over the audio payload only, ignoring tag containers.

    FLAC: STREAMINFO block plus every audio frame. WAV: ``fmt `` and ``data``
    chunks. MP4: every ``mdat`` atom. Two files with equal digests carry the
    same encoded audio regardless of their tags, padding, or chunk layout.
    """
    container = sniff_container(path)
    reader = _PAYLOADS.get(container)
    if reader is None:
        raise TagError(f"tag editing is not supported for {container.value} files")
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        f.seek(0, 2)
        reader(f, f.tell(), digest)
    return digest.hexdigest()


# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------


def _merged_pairs(current: Mapping[str, Any], updates: Updates) -> dict[str, tuple[int | None, int | None]]:
    """New ``(number, total)`` for each of track/disc that ``updates`` touches."""
    pairs: dict[str, tuple[int | None, int | None]] = {}
    for kind in ("track", "disc"):
        keys = (f"{kind}_number", f"{kind}_total")
        if any(k in updates for k in keys):
            number, total = (updates[k] if k in updates else current.get(k) for k in keys)
            pairs[kind] = (number, total)  # type: ignore[assignment]
    return pairs


def validate_updates(updates: Updates) -> None:
    unknown = set(updates) - set(TAG_FIELDS)
    if unknown:
        raise TagError(f"unknown tag fields: {sorted(unknown)}")
    for name, value in updates.items():
        if value is None:
            continue
        if name in INT_TAG_FIELDS:
            if not isinstance(value, int) or isinstance(value, bool) or value < 1:
                raise TagError(f"{name} must be a positive integer")
        elif not isinstance(value, str) or not value.strip() or "\x00" in value:
            raise TagError(f"{name} must be non-empty text without NUL characters")


_VORBIS_TEXT = {
    "title": "TITLE", "artist": "ARTIST", "album": "ALBUM",
    "album_artist": "ALBUMARTIST", "genre": "GENRE", "date": "DATE",
}  # fmt: skip
# kind -> (number key, total key, legacy total key to clear)
_VORBIS_PAIRS = {
    "track": ("TRACKNUMBER", "TRACKTOTAL", "TOTALTRACKS"),
    "disc": ("DISCNUMBER", "DISCTOTAL", "TOTALDISCS"),
}


def _write_flac(path: Path, updates: Updates, pairs: Mapping[str, tuple[Any, Any]]) -> None:
    audio = FLAC(str(path))
    if audio.tags is None:
        audio.add_tags()
    tags = audio.tags

    def put(key: str, value: str | int | None) -> None:
        if value is None:
            if key in tags:
                del tags[key]
        else:
            tags[key] = [str(value)]

    for name, key in _VORBIS_TEXT.items():
        if name in updates:
            put(key, updates[name])
    for kind, (number, total) in pairs.items():
        number_key, total_key, legacy_key = _VORBIS_PAIRS[kind]
        put(number_key, number)
        put(total_key, total)
        put(legacy_key, None)  # would contradict the total written above
    audio.save()


_ID3_TEXT = {
    "title": TIT2, "artist": TPE1, "album": TALB,
    "album_artist": TPE2, "genre": TCON, "date": TDRC,
}  # fmt: skip
_ID3_PAIRS = {"track": ("TRCK", TRCK), "disc": ("TPOS", TPOS)}


def _write_wav(path: Path, updates: Updates, pairs: Mapping[str, tuple[Any, Any]]) -> None:
    audio = WAVE(str(path))
    if audio.tags is None:
        audio.add_tags()
    tags = audio.tags

    for name, frame in _ID3_TEXT.items():
        if name in updates:
            tags.delall(frame.__name__)
            if updates[name] is not None:
                tags.add(frame(encoding=Encoding.UTF8, text=[updates[name]]))
    for kind, (number, total) in pairs.items():
        frame_id, frame = _ID3_PAIRS[kind]
        tags.delall(frame_id)
        if number is None and total is not None:
            raise TagError(f"ID3 cannot store a {kind} total without a {kind} number")
        if number is not None:
            text = f"{number}/{total}" if total else str(number)
            tags.add(frame(encoding=Encoding.UTF8, text=[text]))
    version = 3 if tags.version[:2] == (2, 3) else 4  # keep the file's ID3v2 version
    audio.save(v2_version=version)


_MP4_TEXT = {
    "title": "\xa9nam", "artist": "\xa9ART", "album": "\xa9alb",
    "album_artist": "aART", "genre": "\xa9gen", "date": "\xa9day",
}  # fmt: skip
_MP4_PAIRS = {"track": "trkn", "disc": "disk"}


def _write_mp4(path: Path, updates: Updates, pairs: Mapping[str, tuple[Any, Any]]) -> None:
    audio = MP4(str(path))
    if audio.tags is None:
        audio.add_tags()
    tags = audio.tags
    for name, key in _MP4_TEXT.items():
        if name in updates:
            if updates[name] is None:
                tags.pop(key, None)
            else:
                tags[key] = [updates[name]]
    for kind, (number, total) in pairs.items():
        key = _MP4_PAIRS[kind]
        if number is None and total is None:
            tags.pop(key, None)
        else:
            tags[key] = [(number or 0, total or 0)]
    audio.save()


_WRITERS: dict[Container, Callable[[Path, Updates, Mapping[str, tuple[Any, Any]]], None]] = {
    Container.FLAC: _write_flac,
    Container.WAV: _write_wav,
    Container.MP4: _write_mp4,
}


def write_tags_in_place(path: Path, updates: Updates, current: Mapping[str, Any]) -> None:
    """Apply ``updates`` to the tags of ``path`` with mutagen, in place.

    ``current`` holds the file's present logical fields (needed to merge
    ``track_number`` and ``track_total``, which share one tag in ID3 and MP4).
    Callers that need crash safety edit a copy; see ``backend.db.tagger``.
    """
    validate_updates(updates)
    container = sniff_container(path)
    writer = _WRITERS.get(container)
    if writer is None:
        raise TagError(f"tag editing is not supported for {container.value} files")
    try:
        writer(path, updates, _merged_pairs(current, updates))
    except TagError:
        raise
    except Exception as exc:  # mutagen raises MutagenError, struct.error, ...
        raise TagError(f"could not write tags: {exc}") from exc


# ---------------------------------------------------------------------------
# Embedded pictures (artwork)
# ---------------------------------------------------------------------------


def _sha(data: bytes) -> str:
    return hashlib.sha256(bytes(data)).hexdigest()


def embedded_picture_hashes(path: Path) -> list[str]:
    """SHA-256 of every embedded picture, in file order. Empty for other containers."""
    container = sniff_container(path)
    if container == Container.FLAC:
        return [_sha(p.data) for p in FLAC(str(path)).pictures]
    if container == Container.WAV:
        tags = WAVE(str(path)).tags
        return [_sha(f.data) for f in tags.getall("APIC")] if tags else []
    if container == Container.MP4:
        tags = MP4(str(path)).tags
        return [_sha(c) for c in tags.get("covr", [])] if tags else []
    return []


def embed_front_cover_in_place(path: Path, cover: Cover) -> None:
    container = sniff_container(path)
    if container == Container.FLAC:
        audio = FLAC(str(path))
        pic = Picture()
        pic.type, pic.mime, pic.desc, pic.data = _FRONT_COVER, cover.mime, "", cover.data
        audio.add_picture(pic)
        audio.save()
    elif container == Container.WAV:
        audio = WAVE(str(path))
        if audio.tags is None:
            audio.add_tags()
        audio.tags.add(APIC(encoding=Encoding.UTF8, mime=cover.mime, type=_FRONT_COVER, desc="", data=cover.data))
        version = 3 if audio.tags.version[:2] == (2, 3) else 4
        audio.save(v2_version=version)
    elif container == Container.MP4:
        audio = MP4(str(path))
        if audio.tags is None:
            audio.add_tags()
        fmt = MP4Cover.FORMAT_PNG if cover.mime == "image/png" else MP4Cover.FORMAT_JPEG
        audio.tags["covr"] = list(audio.tags.get("covr", [])) + [MP4Cover(cover.data, imageformat=fmt)]
        audio.save()
    else:
        raise TagError(f"artwork cannot be saved into {container.value} files")


def remove_pictures_in_place(path: Path, sha256: str) -> None:
    container = sniff_container(path)
    if container == Container.FLAC:
        audio = FLAC(str(path))
        keep = [p for p in audio.pictures if _sha(p.data) != sha256]
        audio.clear_pictures()
        for p in keep:
            audio.add_picture(p)
        audio.save()
    elif container == Container.WAV:
        audio = WAVE(str(path))
        if audio.tags is None:
            return
        keep = [f for f in audio.tags.getall("APIC") if _sha(f.data) != sha256]
        audio.tags.delall("APIC")
        for f in keep:
            audio.tags.add(f)
        version = 3 if audio.tags.version[:2] == (2, 3) else 4
        audio.save(v2_version=version)
    elif container == Container.MP4:
        audio = MP4(str(path))
        if audio.tags is None:
            return
        keep = [c for c in audio.tags.get("covr", []) if _sha(c) != sha256]
        if keep:
            audio.tags["covr"] = keep
        elif "covr" in audio.tags:
            del audio.tags["covr"]
        audio.save()
    else:
        raise TagError(f"artwork cannot be edited in {container.value} files")


__all__ = [
    "MAX_COVER_BYTES",
    "TagError",
    "audio_payload_digest",
    "logical_fields",
    "read_tag_info",
    "sniff_image_mime",
    "validate_updates",
    "write_tags_in_place",
]
