"""Lyrics: LRC parsing and reading/writing lyrics embedded in audio tags.

FLAC uses the Vorbis comments ``LYRICS`` / ``UNSYNCEDLYRICS``, WAV and AIFF an
ID3 ``USLT`` frame, and MP4 the ``©lyr`` atom. Only FLAC, WAV and MP4 are
written. This module never decodes audio.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from mutagen.aiff import AIFF
from mutagen.flac import FLAC
from mutagen.id3 import USLT, Encoding
from mutagen.mp4 import MP4
from mutagen.wave import WAVE

from backend.dsp import Container, sniff_container

WRITABLE_CONTAINERS = frozenset({Container.FLAC, Container.WAV, Container.MP4})
MAX_LYRICS_CHARS = 100_000

_TS = re.compile(r"\[(\d+):([0-5]\d)(?:[.:](\d{1,3}))?\]")
_META = re.compile(r"^\[([A-Za-z]+):(.*)\]\s*$")


class LyricsError(ValueError):
    """Lyrics text is invalid or the file cannot hold lyrics."""


@dataclass(frozen=True)
class LyricLine:
    time_s: float | None
    text: str


@dataclass(frozen=True)
class Lyrics:
    kind: Literal["synced", "plain"]
    text: str
    lines: tuple[LyricLine, ...]

    def to_dict(self) -> dict:
        return {
            "kind": self.kind,
            "text": self.text,
            "lines": [{"time_s": ln.time_s, "text": ln.text} for ln in self.lines],
        }


def normalize_lyrics_text(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n").rstrip()


def validate_lyrics_text(text: str) -> str:
    text = normalize_lyrics_text(text)
    if not text.strip():
        raise LyricsError("lyrics are empty")
    if len(text) > MAX_LYRICS_CHARS:
        raise LyricsError(f"lyrics are longer than {MAX_LYRICS_CHARS} characters")
    if "\x00" in text:
        raise LyricsError("lyrics contain a NUL character")
    return text


def _leading_timestamps(line: str) -> tuple[list[float], str] | None:
    """Timestamps at the start of ``line`` and the remaining text, or ``None``."""
    times: list[float] = []
    pos = 0
    while pos < len(line) and line[pos] == "[":
        m = _TS.match(line, pos)
        if not m:
            break
        frac = m.group(3) or ""
        times.append(int(m.group(1)) * 60 + int(m.group(2)) + (int(frac) / 10 ** len(frac) if frac else 0.0))
        pos = m.end()
    return (times, line[pos:].strip()) if times else None


def parse_lrc(text: str) -> list[LyricLine]:
    offset_s = 0.0
    entries: list[tuple[float, int, str]] = []
    for raw in text.splitlines():
        line = raw.strip()
        parsed = _leading_timestamps(line)
        if parsed is None:
            meta = _META.match(line)
            if meta and meta.group(1).lower() == "offset":
                try:
                    offset_s = int(meta.group(2).strip()) / 1000.0
                except ValueError:
                    pass
            continue
        times, body = parsed
        for t in times:
            entries.append((t, len(entries), body))
    entries.sort(key=lambda e: (e[0], e[1]))
    return [LyricLine(max(0.0, round(t - offset_s, 3)), body) for t, _, body in entries]


def parse_lyrics(text: str) -> Lyrics:
    text = normalize_lyrics_text(text)
    lines = parse_lrc(text)
    if lines:
        return Lyrics("synced", text, tuple(lines))
    return Lyrics("plain", text, tuple(LyricLine(None, ln) for ln in text.split("\n")))


def format_lrc(lines: Iterable[LyricLine]) -> str:
    out = []
    for ln in lines:
        cs = round((ln.time_s or 0.0) * 100)
        m, rem = divmod(cs, 6000)
        out.append(f"[{m:02d}:{rem // 100:02d}.{rem % 100:02d}] {ln.text}".rstrip())
    return "\n".join(out)


# ---------------------------------------------------------------------------
# Tag access
# ---------------------------------------------------------------------------


def _pick(values: list[str]) -> str | None:
    """Prefer synced text; otherwise the first non-empty value."""
    values = [normalize_lyrics_text(v) for v in values if v and v.strip()]
    for v in values:
        if parse_lrc(v):
            return v
    return values[0] if values else None


def read_embedded_lyrics(path: Path) -> str | None:
    container = sniff_container(path)
    if container == Container.FLAC:
        tags = FLAC(str(path)).tags
        if not tags:
            return None
        lyr = "\n".join(tags.get("LYRICS", [])) or None
        uns = "\n".join(tags.get("UNSYNCEDLYRICS", [])) or None
        return _pick([v for v in (lyr, uns) if v])
    if container in (Container.WAV, Container.AIFF):
        audio = WAVE(str(path)) if container == Container.WAV else AIFF(str(path))
        if audio.tags is None:
            return None
        return _pick([f.text for f in audio.tags.getall("USLT")])
    if container == Container.MP4:
        tags = MP4(str(path)).tags
        return _pick(list(tags.get("\xa9lyr", []))) if tags else None
    return None


def write_lyrics_in_place(path: Path, text: str) -> None:
    container = sniff_container(path)
    if container == Container.FLAC:
        audio = FLAC(str(path))
        if audio.tags is None:
            audio.add_tags()
        audio.tags["LYRICS"] = [text]
        if "UNSYNCEDLYRICS" in audio.tags:
            del audio.tags["UNSYNCEDLYRICS"]
        audio.save()
    elif container == Container.WAV:
        audio = WAVE(str(path))
        if audio.tags is None:
            audio.add_tags()
        audio.tags.delall("USLT")
        audio.tags.add(USLT(encoding=Encoding.UTF8, lang="XXX", desc="", text=text))
        version = 3 if audio.tags.version[:2] == (2, 3) else 4
        audio.save(v2_version=version)
    elif container == Container.MP4:
        audio = MP4(str(path))
        if audio.tags is None:
            audio.add_tags()
        audio.tags["\xa9lyr"] = [text]
        audio.save()
    else:
        raise LyricsError(f"lyrics cannot be saved into {container.value} files")
