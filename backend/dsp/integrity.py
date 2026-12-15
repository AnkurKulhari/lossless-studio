"""Integrity checks: FLAC MD5 verification and zero-padded bit-depth detection.

The Computed_MD5 follows the FLAC format: interleaved samples, signed,
little-endian, each packed into ``ceil(bits / 8)`` bytes.

Bit-depth analysis finds the trailing zero bits shared by every sample in
every channel (Padded_Bits). Effective_Bit_Depth is the container bit depth
minus Padded_Bits.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from enum import StrEnum
from typing import Any

import numpy as np

from backend.dsp.models import Codec, DecodedAudio, SampleFormat


class Md5Status(StrEnum):
    MATCH = "MATCH"
    MISMATCH = "MISMATCH"
    NOT_PRESENT = "NOT_PRESENT"
    NOT_APPLICABLE = "NOT_APPLICABLE"


@dataclass(frozen=True)
class Md5Result:
    status: Md5Status
    stored_md5_hex: str | None  # lowercase hex; None when absent
    computed_md5_hex: str | None  # lowercase hex; None when not computed

    def to_dict(self) -> dict[str, Any]:
        """JSON-safe dict: status as a string, absent digests as ``None``."""
        return {
            "status": self.status.value,
            "stored_md5_hex": self.stored_md5_hex,
            "computed_md5_hex": self.computed_md5_hex,
        }


def compute_pcm_md5(
    samples: np.ndarray, bits_per_sample: int, chunk_frames: int = 1 << 16
) -> bytes:
    """MD5 digest of Native_Scale integer ``samples`` in FLAC packing.

    ``samples`` has shape ``(frames, channels)`` (1-D is treated as one
    channel). Rows are hashed in C order, so channels are interleaved. Each
    sample contributes its low ``ceil(bits_per_sample / 8)`` bytes in
    little-endian order, which for two's complement is the sign-correct narrow
    encoding. Hashing runs in chunks of ``chunk_frames`` frames to bound the
    size of temporary copies.

    Raises ``ValueError`` for a non-integer dtype, ``bits_per_sample`` outside
    [1, 32], or ``chunk_frames < 1``.
    """
    arr = np.asarray(samples)
    if arr.dtype.kind not in "iu":
        raise ValueError(f"MD5 requires integer samples, got {arr.dtype}")
    if not 1 <= bits_per_sample <= 32:
        raise ValueError(f"bits_per_sample must be in [1, 32], got {bits_per_sample}")
    if chunk_frames < 1:
        raise ValueError(f"chunk_frames must be at least 1, got {chunk_frames}")
    if arr.ndim == 1:
        arr = arr[:, np.newaxis]
    elif arr.ndim != 2:
        raise ValueError(f"samples must be 1-D or 2-D, got {arr.ndim}-D")

    width = (bits_per_sample + 7) // 8
    digest = hashlib.md5()
    for start in range(0, arr.shape[0], chunk_frames):
        chunk = arr[start : start + chunk_frames]
        # Little-endian int32 bytes: the low `width` bytes of each sample are
        # its two's complement encoding truncated to `width` bytes.
        le = np.ascontiguousarray(chunk.astype("<i4", copy=False))
        quads = le.view(np.uint8).reshape(-1, 4)
        digest.update(quads[:, :width].tobytes())
    return digest.digest()


def verify_flac_md5(audio: DecodedAudio) -> Md5Result:
    """Compare the FLAC Stored_MD5 with the MD5 of the decoded samples.

    Returns ``NOT_APPLICABLE`` for non-FLAC audio (nothing is computed),
    ``NOT_PRESENT`` when the file has no Stored_MD5 (the computed hash is still
    reported), and otherwise ``MATCH`` or ``MISMATCH``. Digests are lowercase hex.
    """
    meta = audio.metadata
    if meta.codec != Codec.FLAC:
        return Md5Result(Md5Status.NOT_APPLICABLE, None, None)
    if meta.bits_per_sample is None:
        raise ValueError("FLAC audio requires bits_per_sample")

    computed = compute_pcm_md5(audio.samples, meta.bits_per_sample)
    stored = meta.flac_md5
    if stored is None:
        return Md5Result(Md5Status.NOT_PRESENT, None, computed.hex())
    status = Md5Status.MATCH if computed == stored else Md5Status.MISMATCH
    return Md5Result(status, stored.hex(), computed.hex())


class BitDepthStatus(StrEnum):
    OK = "OK"
    SILENT = "SILENT"
    NOT_APPLICABLE = "NOT_APPLICABLE"


@dataclass(frozen=True)
class BitDepthResult:
    status: BitDepthStatus
    container_bits: int | None  # None for float audio
    effective_bits: int | None  # None unless status is OK
    padded_bits: int  # shared trailing zero bits; 0 when silent or not applicable
    is_zero_padded: bool

    def to_dict(self) -> dict[str, Any]:
        """JSON-safe dict: status as a string, absent values as ``None``."""
        return {
            "status": self.status.value,
            "container_bits": self.container_bits,
            "effective_bits": self.effective_bits,
            "padded_bits": self.padded_bits,
            "is_zero_padded": self.is_zero_padded,
        }


@dataclass(frozen=True)
class IntegrityReport:
    md5: Md5Result
    bit_depth: BitDepthResult

    def to_dict(self) -> dict[str, Any]:
        return {"md5": self.md5.to_dict(), "bit_depth": self.bit_depth.to_dict()}


def analyze_bit_depth(
    audio: DecodedAudio, chunk_samples: int = 1 << 20
) -> BitDepthResult:
    """Detect zero-padded bit depth in integer PCM audio.

    ORs the uint32 bit patterns of every sample in every channel, then counts
    the trailing zeros of the accumulated value. ORing two's complement
    patterns is valid because ``-x`` has the same trailing-zero count as ``x``.
    The reduction runs in chunks of ``chunk_samples`` to bound temporary copies.

    Returns ``NOT_APPLICABLE`` for float audio and ``SILENT`` (effective bits
    ``None``, padded bits 0) when every sample is zero.

    Raises ``ValueError`` if integer audio lacks ``bits_per_sample`` or
    ``chunk_samples < 1``.
    """
    meta = audio.metadata
    if meta.sample_format == SampleFormat.FLOAT:
        return BitDepthResult(BitDepthStatus.NOT_APPLICABLE, None, None, 0, False)
    bits = meta.bits_per_sample
    if bits is None:
        raise ValueError("INT audio requires bits_per_sample")
    if chunk_samples < 1:
        raise ValueError(f"chunk_samples must be at least 1, got {chunk_samples}")

    flat = audio.samples.reshape(-1)
    acc = 0
    for start in range(0, flat.size, chunk_samples):
        chunk = np.ascontiguousarray(flat[start : start + chunk_samples], dtype=np.int32)
        acc |= int(np.bitwise_or.reduce(chunk.view(np.uint32)))

    if acc == 0:
        return BitDepthResult(BitDepthStatus.SILENT, bits, None, 0, False)

    trailing_zeros = (acc & -acc).bit_length() - 1
    return BitDepthResult(
        BitDepthStatus.OK,
        bits,
        bits - trailing_zeros,
        trailing_zeros,
        trailing_zeros > 0,
    )


def check_integrity(audio: DecodedAudio) -> IntegrityReport:
    """Run FLAC MD5 verification and bit-depth analysis on decoded audio."""
    return IntegrityReport(
        md5=verify_flac_md5(audio),
        bit_depth=analyze_bit_depth(audio),
    )
