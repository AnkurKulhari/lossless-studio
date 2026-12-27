"""Lyrics: LRC parsing and reading/writing lyrics embedded in audio tags.

FLAC uses Vorbis lyrics comments, WAV and AIFF an
ID3 ``USLT`` frame, and MP4 the ``©lyr`` atom. Only FLAC, WAV and MP4 are
written. This module never decodes audio.
"""

from __future__ import annotations

import re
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

_TIME = r"(\d{1,6}):([0-5]?\d)(?:[.,:](\d{1,6}))?"
_TS = re.compile(rf"\[{_TIME}\]")
_WORD_TS = re.compile(rf"<{_TIME}>")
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


def _seconds(match: re.Match[str]) -> float:
    minutes, seconds, fraction = match.groups()
    return int(minutes) * 60 + int(seconds) + float("0." + (fraction or "0"))


def parse_lrc(text: str) -> list[LyricLine]:
    offset_s = 0.0
    entries: list[tuple[float, str]] = []
    # Some taggers store literal line escapes or concatenate several cues in one field.
    for raw in text.replace(r"\r\n", "\n").replace(r"\n", "\n").splitlines():
        line = raw.strip().lstrip("\ufeff\u200b").lstrip()
        meta = _META.fullmatch(line)
        if meta:
            value = meta.group(2).strip()
            if meta.group(1).lower() == "offset" and re.fullmatch(r"[+-]?\d{1,9}", value):
                offset_s = int(value) / 1000
            continue
        # Enhanced LRC can start with a word cue instead of a separate line cue.
        first_word = _WORD_TS.match(line)
        if first_word:
            entries.append((_seconds(first_word), _WORD_TS.sub("", line).strip()))
            continue
        if not _TS.match(line):
            continue
        times: list[float] = []
        pos = 0
        for match in _TS.finditer(line):
            body = line[pos:match.start()].strip()
            if body:
                # Adjacent cues repeat the same line. Text between cues starts a new line.
                body = _WORD_TS.sub("", body).strip()
                entries.extend((t, body) for t in times)
                times.clear()
            times.append(_seconds(match))
            pos = match.end()
        body = _WORD_TS.sub("", line[pos:]).strip()
        entries.extend((t, body) for t in times)
    entries.sort(key=lambda entry: entry[0])
    return [LyricLine(max(0.0, round(t - offset_s, 3)), body) for t, body in entries]


def parse_lyrics(text: str) -> Lyrics:
    text = normalize_lyrics_text(text)
    lines = parse_lrc(text)
    if lines:
        return Lyrics("synced", text, tuple(lines))
    return Lyrics("plain", text, tuple(LyricLine(None, ln) for ln in text.split("\n")))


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
        return _pick(["\n".join(tags.get(key, [])) for key in ("LYRICS", "SYNCEDLYRICS", "UNSYNCEDLYRICS")])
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
        for key in ("SYNCEDLYRICS", "UNSYNCEDLYRICS"):
            if key in audio.tags:
                del audio.tags[key]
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
