"""Synthetic signal generators and file writers for the DSP test suite.

Float signals have shape ``(frames, channels)`` with full scale at +/-1.0.
Integer ("native") signals are int32 arrays of shape ``(frames, channels)``
holding values at their native bit depth, e.g. [-32768, 32767] for 16-bit.
"""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import soundfile as sf

# (container, bit depth) -> libsndfile subtype
_SUBTYPES: dict[tuple[str, int], str] = {
    ("WAV", 8): "PCM_U8",
    ("WAV", 16): "PCM_16",
    ("WAV", 24): "PCM_24",
    ("WAV", 32): "PCM_32",
    ("FLAC", 8): "PCM_S8",
    ("FLAC", 16): "PCM_16",
    ("FLAC", 24): "PCM_24",
    ("CAF", 16): "ALAC_16",
    ("CAF", 24): "ALAC_24",
}

_FLAC_MD5_OFFSET = 26  # "fLaC" (4) + block header (4) + STREAMINFO offset 18
_FLAC_MD5_LENGTH = 16


def _num_frames(seconds: float, fs: int) -> int:
    return int(round(seconds * fs))


def sine(freq: float, amp: float, seconds: float, fs: int, phase: float = 0.0) -> np.ndarray:
    """Return a mono sine tone as float64 of shape ``(frames, 1)``.

    ``amp`` is linear amplitude (1.0 = full scale); ``phase`` is in radians.
    """
    t = np.arange(_num_frames(seconds, fs), dtype=np.float64) / fs
    return (amp * np.sin(2.0 * np.pi * freq * t + phase))[:, np.newaxis]


def white_noise(
    seconds: float,
    fs: int,
    rms_dbfs: float = -20.0,
    seed: int = 0,
    channels: int = 1,
) -> np.ndarray:
    """Return Gaussian white noise, float64, shape ``(frames, channels)``.

    Each channel is independently drawn and then scaled so its RMS equals
    ``rms_dbfs`` (dB relative to full scale 1.0). Output is not clipped.
    """
    rng = np.random.default_rng(seed)
    x = rng.standard_normal((_num_frames(seconds, fs), channels))
    rms = np.sqrt(np.mean(x**2, axis=0, keepdims=True))
    rms = np.where(rms == 0.0, 1.0, rms)
    return x / rms * 10.0 ** (rms_dbfs / 20.0)


def brickwall_lowpass(x: np.ndarray, fs: int, cutoff_hz: float) -> np.ndarray:
    """Zero all FFT bins above ``cutoff_hz``; simulates a lossy encoder band limit."""
    x = np.asarray(x, dtype=np.float64)
    spectrum = np.fft.rfft(x, axis=0)
    freqs = np.fft.rfftfreq(x.shape[0], d=1.0 / fs)
    spectrum[freqs > cutoff_hz] = 0.0
    return np.fft.irfft(spectrum, n=x.shape[0], axis=0)


def quantize(x: np.ndarray, bits: int, dither: str = "tpdf", seed: int = 0) -> np.ndarray:
    """Quantize float samples in ``[-1, 1)`` to native-scale int32.

    ``dither="tpdf"`` adds triangular noise of +/-1 LSB peak (sum of two
    uniform +/-0.5 LSB variables) before rounding; ``dither="none"`` only
    rounds. Results are clipped to the signed range of ``bits``.
    """
    if dither not in ("tpdf", "none"):
        raise ValueError(f"unknown dither: {dither!r}")
    scale = float(2 ** (bits - 1))
    scaled = np.asarray(x, dtype=np.float64) * scale
    if dither == "tpdf":
        rng = np.random.default_rng(seed)
        scaled = (
            scaled
            + rng.uniform(-0.5, 0.5, size=scaled.shape)
            + rng.uniform(-0.5, 0.5, size=scaled.shape)
        )
    q = np.clip(np.rint(scaled), -scale, scale - 1.0)
    return q.astype(np.int32)


def zero_pad(native: np.ndarray, from_bits: int, to_bits: int) -> np.ndarray:
    """Re-express ``from_bits`` native ints at ``to_bits`` (``native << (to_bits - from_bits)``)."""
    if to_bits < from_bits:
        raise ValueError("to_bits must be >= from_bits")
    padded = np.asarray(native).astype(np.int64) << (to_bits - from_bits)
    return padded.astype(np.int32)


def write_pcm(path: str | Path, native: np.ndarray, bits: int, fs: int, fmt: str) -> None:
    """Write native-scale integers to a WAV, FLAC, or CAF-ALAC file.

    ``fmt`` is ``"WAV"``, ``"FLAC"`` or ``"CAF"`` (ALAC). Values are
    left-aligned into int32 (``native << (32 - bits)``) as libsndfile expects.
    """
    fmt = fmt.upper()
    try:
        subtype = _SUBTYPES[(fmt, bits)]
    except KeyError:
        raise ValueError(f"unsupported container/bit depth: {fmt} {bits}") from None
    data = np.asarray(native)
    if data.ndim == 1:
        data = data[:, np.newaxis]
    left_aligned = (data.astype(np.int64) << (32 - bits)).astype(np.int32)
    sf.write(str(path), left_aligned, fs, subtype=subtype, format=fmt)


def patch_flac_md5(path: str | Path, digest: bytes) -> None:
    """Overwrite the STREAMINFO MD5 signature (file bytes 26-41) of a FLAC file."""
    if len(digest) != _FLAC_MD5_LENGTH:
        raise ValueError("digest must be 16 bytes")
    with open(path, "r+b") as f:
        if f.read(4) != b"fLaC":
            raise ValueError("not a FLAC file starting with 'fLaC'")
        f.seek(_FLAC_MD5_OFFSET)
        f.write(digest)


def piano_like(
    seconds: float,
    fs: int,
    rms_dbfs: float = -30.0,
    seed: int = 0,
    channels: int = 2,
) -> np.ndarray:
    """Return a synthetic piano phrase, float64, shape ``(frames, channels)``.

    Every 0.4 s a note (C2-C6) starts, built from 16 slightly inharmonic partials
    that decay exponentially (higher partials faster), so the spectrum is
    harmonic, falls off with frequency, and has a sustained tail like a real
    piano. Partials never exceed 16 kHz. The whole signal is scaled so its RMS
    over all channels equals ``rms_dbfs``.
    """
    rng = np.random.default_rng(seed)
    n = _num_frames(seconds, fs)
    t = np.arange(n, dtype=np.float64) / fs
    out = np.zeros((n, channels))
    for onset in np.arange(0.0, seconds, 0.4):
        f0 = 65.41 * 2.0 ** (rng.integers(0, 49) / 12.0)  # C2 .. C6
        pan = rng.uniform(0.3, 0.7)
        i0 = int(onset * fs)
        tt = t[i0:] - onset
        note = np.zeros_like(tt)
        for k in range(1, 17):
            f = f0 * k * math.sqrt(1.0 + 4e-4 * k * k)
            if f > 16_000.0:
                break
            decay = 1.5 + 0.8 * k
            note += (1.0 / k) * np.exp(-decay * tt) * np.sin(2.0 * np.pi * f * tt + rng.uniform(0, 2 * np.pi))
        note *= np.minimum(1.0, tt / 0.003)  # 3 ms attack
        for ch in range(channels):
            gain = pan if ch == 0 else 1.0 - pan
            out[i0:, ch] += gain * note
    rms = math.sqrt(float(np.mean(out**2)))
    return out / (rms if rms > 0 else 1.0) * 10.0 ** (rms_dbfs / 20.0)
