"""Shared data models for the DSP analysis engine.

``DecodedAudio`` holds decoded samples plus ``AudioMetadata``. Integer audio is
stored in Native_Scale: an N-bit sample lives in an int32 with values in
``[-2**(N-1), 2**(N-1) - 1]`` (not left-aligned). Float audio is float64.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass
from enum import StrEnum
from functools import cached_property
from pathlib import Path
from typing import Any

import numpy as np


class Container(StrEnum):
    FLAC = "FLAC"
    WAV = "WAV"
    CAF = "CAF"
    AIFF = "AIFF"
    MP4 = "MP4"


class Codec(StrEnum):
    FLAC = "FLAC"
    PCM = "PCM"
    ALAC = "ALAC"


class SampleFormat(StrEnum):
    INT = "INT"
    FLOAT = "FLOAT"


def _json_safe(value: Any) -> Any:
    """Convert a metadata value to a JSON-safe equivalent."""
    if isinstance(value, StrEnum):
        return value.value
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).hex()
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, Mapping):
        return {str(k): _json_safe(v) for k, v in value.items()}
    if isinstance(value, (tuple, list)):
        return [_json_safe(v) for v in value]
    return value


@dataclass(frozen=True)
class AudioMetadata:
    path: Path | None
    container: Container
    codec: Codec
    sample_rate: int
    channels: int
    bits_per_sample: int | None  # container bit depth; None for float
    sample_format: SampleFormat
    frames: int
    duration_s: float
    file_size_bytes: int | None
    flac_md5: bytes | None  # 16 bytes; None when non-FLAC or stored as all zeros
    tags: Mapping[str, tuple[str, ...]]  # lowercase keys
    warnings: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        """Return a JSON-safe dict: enums as strings, bytes as lowercase hex,
        ``Path`` as ``str``, tuples as lists, non-finite floats as ``None``."""
        return {
            "path": _json_safe(self.path),
            "container": _json_safe(self.container),
            "codec": _json_safe(self.codec),
            "sample_rate": self.sample_rate,
            "channels": self.channels,
            "bits_per_sample": self.bits_per_sample,
            "sample_format": _json_safe(self.sample_format),
            "frames": self.frames,
            "duration_s": _json_safe(self.duration_s),
            "file_size_bytes": self.file_size_bytes,
            "flac_md5": _json_safe(self.flac_md5),
            "tags": _json_safe(self.tags),
            "warnings": _json_safe(self.warnings),
        }


# eq=False: ``samples`` is an ndarray, so generated field-wise ``==`` would be
# ambiguous. Identity equality is the useful semantics for a decoded buffer.
# No ``slots``: ``cached_property`` stores its value in the instance ``__dict__``
# directly, which bypasses the frozen ``__setattr__``.
@dataclass(frozen=True, eq=False)
class DecodedAudio:
    samples: np.ndarray  # (frames, channels); int32 native-scale for INT, float64 for FLOAT
    metadata: AudioMetadata

    @cached_property
    def float_samples(self) -> np.ndarray:
        """float32 view of shape (frames, channels).

        INT audio becomes ``samples / 2**(bits-1)``; FLOAT audio is cast to float32.
        """
        if self.metadata.sample_format == SampleFormat.FLOAT:
            return self.samples.astype(np.float32)
        bits = self.metadata.bits_per_sample
        if bits is None:
            raise ValueError("INT audio requires bits_per_sample")
        # Converting first and scaling by a power of two keeps this in float32
        # (no float64 temporary) and gives the same result as dividing exactly.
        return self.samples.astype(np.float32) * np.float32(2.0 ** -(bits - 1))

    @classmethod
    def from_pcm(
        cls,
        samples: np.ndarray,
        sample_rate: int,
        bits_per_sample: int | None,
        codec: Codec = Codec.PCM,
        container: Container = Container.WAV,
    ) -> DecodedAudio:
        """Build in-memory audio from PCM samples.

        ``bits_per_sample=None`` means float audio (stored as float64). Otherwise
        ``samples`` must be integers within ``[-2**(b-1), 2**(b-1) - 1]`` and are
        stored as int32. 1-D input is promoted to a single channel.

        Raises ``ValueError`` for bad shape, sample rate, bit depth, dtype, or
        out-of-range values.
        """
        arr = np.asarray(samples)
        if arr.ndim == 1:
            arr = arr[:, np.newaxis]
        elif arr.ndim != 2:
            raise ValueError(f"samples must be 1-D or 2-D, got {arr.ndim}-D")
        frames, channels = arr.shape
        if channels < 1:
            raise ValueError("samples must have at least one channel")
        if sample_rate < 1:
            raise ValueError(f"sample_rate must be positive, got {sample_rate}")

        if bits_per_sample is None:
            if arr.dtype.kind != "f":
                raise ValueError(f"float audio requires a floating dtype, got {arr.dtype}")
            stored = arr.astype(np.float64, copy=False)
            sample_format = SampleFormat.FLOAT
        else:
            if not 1 <= bits_per_sample <= 32:
                raise ValueError(f"bits_per_sample must be in [1, 32], got {bits_per_sample}")
            if arr.dtype.kind not in "iu":
                raise ValueError(f"integer audio requires an integer dtype, got {arr.dtype}")
            lo = -(1 << (bits_per_sample - 1))
            hi = (1 << (bits_per_sample - 1)) - 1
            if arr.size and (int(arr.min()) < lo or int(arr.max()) > hi):
                raise ValueError(
                    f"sample values outside the {bits_per_sample}-bit range [{lo}, {hi}]"
                )
            stored = arr.astype(np.int32, copy=False)
            sample_format = SampleFormat.INT

        metadata = AudioMetadata(
            path=None,
            container=container,
            codec=codec,
            sample_rate=sample_rate,
            channels=channels,
            bits_per_sample=bits_per_sample,
            sample_format=sample_format,
            frames=frames,
            duration_s=frames / sample_rate,
            file_size_bytes=None,
            flac_md5=None,
            tags={},
            warnings=(),
        )
        return cls(samples=stored, metadata=metadata)
