"""Serve a FLAC file to the player as PCM WAV, decoded on the fly, with HTTP Range support.

WebKit (Safari, and the WKWebView in the desktop app) seeks FLAC streams approximately: after a
seek it reports the requested time while playing audio up to several seconds away, which
throws synced lyrics off. In WAV every frame sits at a fixed byte offset, so a seek lands on the
exact sample. The samples are decoded bit-exactly by libsndfile; nothing is resampled, and the
file on disk is never touched.

A byte range maps to frames: ``frame = (byte - 44) // block_align``. Each request seeks the
decoder to the first frame it needs (libFLAC seeks accurately, with or without a SEEKTABLE) and
streams from there, so no converted copy is stored.
"""

from __future__ import annotations

import re
import struct
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import soundfile as sf

HEADER_BYTES = 44
_CHUNK_FRAMES = 32768
_SUBTYPE_BITS = {"PCM_16": 16, "PCM_24": 24}
_RANGE = re.compile(r"^bytes=(\d*)-(\d*)$")


class RangeNotSatisfiable(ValueError):
    """The Range header does not overlap the stream."""


@dataclass(frozen=True)
class PcmSource:
    path: Path
    sample_rate: int
    channels: int
    bits: int
    frames: int

    @property
    def block_align(self) -> int:
        return self.channels * self.bits // 8

    @property
    def size(self) -> int:
        return HEADER_BYTES + self.frames * self.block_align


def pcm_source(path: Path) -> PcmSource | None:
    """A ``PcmSource`` for a 16- or 24-bit FLAC with a known length, else ``None`` (serve as is)."""
    try:
        info = sf.info(str(path))
    except (sf.LibsndfileError, RuntimeError, OSError):
        return None
    bits = _SUBTYPE_BITS.get(info.subtype)
    if info.format != "FLAC" or bits is None or info.frames <= 0 or info.channels < 1:
        return None
    src = PcmSource(path, info.samplerate, info.channels, bits, info.frames)
    # RIFF stores the stream size minus eight in an unsigned 32-bit field.
    return src if src.size - 8 <= 0xFFFFFFFF else None


def wav_header(src: PcmSource) -> bytes:
    data = src.frames * src.block_align
    return (
        b"RIFF" + struct.pack("<I", 36 + data) + b"WAVE"
        + b"fmt " + struct.pack("<IHHIIHH", 16, 1, src.channels, src.sample_rate,
                                src.sample_rate * src.block_align, src.block_align, src.bits)
        + b"data" + struct.pack("<I", data)
    )  # fmt: skip


def parse_range(header: str | None, size: int) -> tuple[int, int] | None:
    """``(first, last)`` inclusive byte positions, or ``None`` for the whole stream.

    Raises ``RangeNotSatisfiable`` for a range outside the stream. Multi-range requests are
    answered with the whole stream (browsers do not send them for media).
    """
    if not header:
        return None
    m = _RANGE.match(header.strip())
    if not m or (not m.group(1) and not m.group(2)):
        return None
    if not m.group(1):  # suffix: the last N bytes
        n = int(m.group(2))
        if n == 0:
            raise RangeNotSatisfiable(header)
        return max(0, size - n), size - 1
    first = int(m.group(1))
    last = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
    if first >= size or last < first:
        raise RangeNotSatisfiable(header)
    return first, last


def _pcm_bytes(block: np.ndarray, bits: int) -> bytes:
    """Little-endian interleaved PCM from libsndfile's int16 / left-aligned int32 frames."""
    if bits == 16:
        return block.astype("<i2", copy=False).tobytes()
    # 24-bit: libsndfile returns int32 with the sample in the top 3 bytes; drop the low byte.
    raw = block.astype("<i4", copy=False).reshape(-1).view(np.uint8).reshape(-1, 4)
    return raw[:, 1:].tobytes()


def iter_bytes(src: PcmSource, first: int, last: int) -> Iterator[bytes]:
    """Bytes ``first..last`` (inclusive) of the WAV stream."""
    if first < HEADER_BYTES:
        yield wav_header(src)[first : min(last + 1, HEADER_BYTES)]
        first = HEADER_BYTES
        if last < first:
            return
    ba = src.block_align
    data_first, data_last = first - HEADER_BYTES, last - HEADER_BYTES
    frame = data_first // ba
    skip = data_first - frame * ba  # bytes of the first frame that lie before the range
    remaining = data_last - data_first + 1
    dtype = "int16" if src.bits == 16 else "int32"
    with sf.SoundFile(str(src.path)) as f:
        f.seek(frame)
        while remaining > 0:
            want = min(_CHUNK_FRAMES, (skip + remaining + ba - 1) // ba)
            block = f.read(want, dtype=dtype, always_2d=True)
            if block.shape[0] == 0:
                # The decoder ended early (truncated file): pad with silence to the promised length.
                yield bytes(remaining)
                return
            out = _pcm_bytes(block, src.bits)[skip : skip + remaining]
            skip = 0
            remaining -= len(out)
            yield out
