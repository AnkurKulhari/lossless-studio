"""Loudness and dynamics analysis: LUFS, LRA, true peak, and report types.

Integrated loudness comes from ``pyloudnorm`` (ITU-R BS.1770-4). Loudness range
uses an in-house K-weighting filter (EBU Tech 3342). True peak is
measured with ``scipy.signal.resample_poly`` oversampling and is never reported
below the sample peak.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

import numpy as np
import pyloudnorm
from scipy.signal import resample_poly, sosfilt

from backend.dsp.models import DecodedAudio, SampleFormat

_MIN_LOUDNESS_DURATION_S = 0.4
_MAX_LOUDNESS_CHANNELS = 5
_CHANNEL_WEIGHTS = (1.0, 1.0, 1.0, 1.41, 1.41)
_LRA_WINDOW_S = 3.0
_LRA_HOP_S = 0.1
_LRA_ABSOLUTE_GATE_LUFS = -70.0
_LRA_RELATIVE_GATE_LU = 20.0
_DR_BLOCK_S = 3.0
_TP_CHUNK_FRAMES = 1 << 18
_TP_MARGIN_FRAMES = 64


def _finite_or_none(value: float | None) -> float | None:
    if value is None:
        return None
    value = float(value)
    return value if math.isfinite(value) else None


@dataclass(frozen=True)
class ClippingReport:
    min_run_length: int
    clipped_samples: int  # total samples inside qualifying runs, all channels
    clip_events: int  # number of qualifying runs, all channels
    longest_run: int  # longest full-scale run of any length, any channel

    def to_dict(self) -> dict[str, Any]:
        """JSON-safe dict of the clipping counts."""
        return {
            "min_run_length": self.min_run_length,
            "clipped_samples": self.clipped_samples,
            "clip_events": self.clip_events,
            "longest_run": self.longest_run,
        }


@dataclass(frozen=True)
class LoudnessReport:
    integrated_lufs: float | None
    loudness_range_lu: float | None
    true_peak_dbtp: float | None
    sample_peak_dbfs: float | None
    dr_score: int | None
    dr_channels: tuple[float | None, ...]
    crest_factor_db: float | None
    clipping: ClippingReport

    def to_dict(self) -> dict[str, Any]:
        """JSON-safe dict: non-finite floats as ``None``, tuples as lists,
        clipping as a nested dict."""
        return {
            "integrated_lufs": _finite_or_none(self.integrated_lufs),
            "loudness_range_lu": _finite_or_none(self.loudness_range_lu),
            "true_peak_dbtp": _finite_or_none(self.true_peak_dbtp),
            "sample_peak_dbfs": _finite_or_none(self.sample_peak_dbfs),
            "dr_score": self.dr_score,
            "dr_channels": [_finite_or_none(v) for v in self.dr_channels],
            "crest_factor_db": _finite_or_none(self.crest_factor_db),
            "clipping": self.clipping.to_dict(),
        }


def integrated_loudness(audio: DecodedAudio) -> float | None:
    """Integrated loudness in LUFS (ITU-R BS.1770-4) via ``pyloudnorm``.

    Returns ``None`` when the audio is shorter than 0.4 s, has more than 5
    channels, or the result is not finite (every block removed by gating).
    """
    meta = audio.metadata
    rate = meta.sample_rate
    samples = audio.float_samples
    frames, channels = samples.shape
    if channels > _MAX_LOUDNESS_CHANNELS or frames < _MIN_LOUDNESS_DURATION_S * rate:
        return None

    meter = pyloudnorm.Meter(rate)
    with np.errstate(divide="ignore", invalid="ignore"):
        value = meter.integrated_loudness(samples.astype(np.float64))
    return _finite_or_none(value)


def _k_weight_sos(sample_rate: int) -> np.ndarray:
    """Two-section SOS for the BS.1770 K-weighting filter (libebur128 parameters)."""
    # Stage 1: high shelf
    f0, gain_db, q = 1681.974450955533, 3.999843853973347, 0.7071752369554196
    k = math.tan(math.pi * f0 / sample_rate)
    vh = 10.0 ** (gain_db / 20.0)
    vb = vh**0.4996667741545416
    a0 = 1.0 + k / q + k * k
    shelf = [
        (vh + vb * k / q + k * k) / a0,
        2.0 * (k * k - vh) / a0,
        (vh - vb * k / q + k * k) / a0,
        1.0,
        2.0 * (k * k - 1.0) / a0,
        (1.0 - k / q + k * k) / a0,
    ]

    # Stage 2: high pass
    f0, q = 38.13547087602444, 0.5003270373238773
    k = math.tan(math.pi * f0 / sample_rate)
    d = 1.0 + k / q + k * k
    high_pass = [1.0, -2.0, 1.0, 1.0, 2.0 * (k * k - 1.0) / d, (1.0 - k / q + k * k) / d]

    return np.array([shelf, high_pass], dtype=np.float64)


def k_weight(x: np.ndarray, sample_rate: int) -> np.ndarray:
    """Apply the BS.1770 K-weighting filter in float64.

    ``x`` is filtered along axis 0, so a 1-D signal or a ``(frames, channels)``
    array both work. The result is float64 with the same shape.
    """
    sos = _k_weight_sos(sample_rate)
    return sosfilt(sos, np.asarray(x, dtype=np.float64), axis=0)


def loudness_range(audio: DecodedAudio) -> float | None:
    """Loudness range (EBU Tech 3342) in LU, or ``None``.

    ``None`` when the audio is shorter than 3 s, has more than 5 channels, or
    no short-term value remains after the -70 LUFS absolute gate.
    """
    rate = audio.metadata.sample_rate
    samples = audio.float_samples
    frames, channels = samples.shape
    if channels > _MAX_LOUDNESS_CHANNELS:
        return None
    win = int(round(_LRA_WINDOW_S * rate))
    hop = int(round(_LRA_HOP_S * rate))
    if frames < _LRA_WINDOW_S * rate or frames < win or hop < 1:
        return None

    power = np.zeros(frames, dtype=np.float64)
    for c in range(channels):
        y = k_weight(samples[:, c], rate)
        power += _CHANNEL_WEIGHTS[c] * (y * y)

    csum = np.concatenate(([0.0], np.cumsum(power)))
    starts = np.arange(0, frames - win + 1, hop)
    z = (csum[starts + win] - csum[starts]) / win
    z = np.maximum(z, 0.0)  # guard against cancellation going slightly negative

    with np.errstate(divide="ignore"):
        loud = -0.691 + 10.0 * np.log10(z)
    keep = loud > _LRA_ABSOLUTE_GATE_LUFS
    if not np.any(keep):
        return None

    relative_gate = -0.691 + 10.0 * math.log10(float(np.mean(z[keep]))) - _LRA_RELATIVE_GATE_LU
    keep &= loud > relative_gate
    if not np.any(keep):
        return None

    values = loud[keep]
    return _finite_or_none(float(np.percentile(values, 95) - np.percentile(values, 10)))


def _oversampled_peak(x: np.ndarray, factor: int) -> float:
    """Largest absolute value of ``x`` (1-D float) oversampled by ``factor``.

    Works in chunks with a margin of extra input samples on each side so the
    filter transient at a chunk edge does not enter the measured slice.
    """
    n = x.shape[0]
    peak = 0.0
    for start in range(0, n, _TP_CHUNK_FRAMES):
        end = min(n, start + _TP_CHUNK_FRAMES)
        lo = max(0, start - _TP_MARGIN_FRAMES)
        hi = min(n, end + _TP_MARGIN_FRAMES)
        seg = np.ascontiguousarray(x[lo:hi], dtype=np.float64)
        y = resample_poly(seg, factor, 1)
        part = y[(start - lo) * factor : (end - lo) * factor]
        if part.size:
            peak = max(peak, float(np.max(np.abs(part))))
    return peak


def true_peak(audio: DecodedAudio) -> tuple[float | None, float | None]:
    """Return ``(true_peak_dbtp, sample_peak_dbfs)``; both ``None`` for silence.

    Oversampling is 4x below 88.2 kHz, 2x below 176.4 kHz, and 1x above. The
    true peak is ``max(sample_peak, oversampled_peak)``.
    """
    x = audio.float_samples
    if x.size == 0:
        return (None, None)
    sp = float(np.max(np.abs(x)))
    if sp == 0.0 or not math.isfinite(sp):
        return (None, None)

    rate = audio.metadata.sample_rate
    factor = 4 if rate < 88_200 else 2 if rate < 176_400 else 1
    tp = sp
    if factor > 1:
        for c in range(x.shape[1]):
            tp = max(tp, _oversampled_peak(x[:, c], factor))
    return (20.0 * math.log10(tp), 20.0 * math.log10(sp))


def _dr_channel(x: np.ndarray, block: int) -> float | None:
    """TT DR Meter value for one channel (1-D float), or ``None`` if silent."""
    n = x.shape[0]
    if n == 0:
        return None
    n_blocks = n // block
    if n_blocks == 0:
        blocks = x.astype(np.float64).reshape(1, n)  # shorter than 3 s: one block
        n_blocks = 1
    else:
        blocks = x[: n_blocks * block].astype(np.float64).reshape(n_blocks, block)

    rms = np.sqrt(2.0 * np.mean(blocks * blocks, axis=1))
    peaks = np.max(np.abs(blocks), axis=1)

    n_top = max(1, int(0.2 * n_blocks))
    top = np.sort(rms)[::-1][:n_top]
    rms_top = math.sqrt(float(np.mean(top * top)))
    peak2 = float(np.sort(peaks)[-2]) if n_blocks >= 2 else float(peaks[0])
    if rms_top == 0.0 or peak2 == 0.0:
        return None
    return _finite_or_none(20.0 * math.log10(peak2 / rms_top))


def dr_score(audio: DecodedAudio) -> tuple[int | None, tuple[float | None, ...]]:
    """DR score (TT DR Meter algorithm) and the per-channel DR values.

    Each channel uses 3 s blocks, block RMS ``sqrt(2 * mean(x^2))``, the
    quadratic mean of the loudest 20% of blocks (at least one), and the
    second-largest block peak. A trailing partial block is dropped when a full
    block exists; shorter audio is one block. The score is the rounded mean of
    the non-silent channel values, or ``None`` when every channel is silent.
    """
    samples = audio.float_samples
    block = int(round(_DR_BLOCK_S * audio.metadata.sample_rate))
    per_channel = tuple(_dr_channel(samples[:, c], block) for c in range(samples.shape[1]))
    values = [v for v in per_channel if v is not None]
    if not values:
        return (None, per_channel)
    return (int(round(sum(values) / len(values))), per_channel)


def crest_factor(audio: DecodedAudio) -> float | None:
    """Crest factor in dB: sample peak over RMS across all channels, ``None`` for silence."""
    x = audio.float_samples.astype(np.float64)
    if x.size == 0:
        return None
    peak = float(np.max(np.abs(x)))
    rms = math.sqrt(float(np.mean(x * x)))
    if peak == 0.0 or rms == 0.0:
        return None
    return _finite_or_none(20.0 * math.log10(peak / rms))


def _run_lengths(mask: np.ndarray) -> np.ndarray:
    """Lengths of consecutive ``True`` runs in a 1-D boolean mask."""
    padded = np.zeros(mask.shape[0] + 2, dtype=np.int8)
    padded[1:-1] = mask
    edges = np.diff(padded)
    starts = np.flatnonzero(edges == 1)
    ends = np.flatnonzero(edges == -1)
    return ends - starts


def count_clipping(
    audio: DecodedAudio, padded_bits: int = 0, min_run_length: int = 3
) -> ClippingReport:
    """Count full-scale runs per channel and aggregate across channels.

    For integer audio, full scale is derived from the effective bit depth
    (container bits minus ``padded_bits``) and shifted back up by
    ``padded_bits``. For float audio, a sample is full scale when ``|x| >= 1.0``.
    A run counts as a clip event when it has at least ``min_run_length``
    samples; ``longest_run`` covers runs of any length.

    Raises ``ValueError`` when ``min_run_length < 1``.
    """
    if min_run_length < 1:
        raise ValueError(f"min_run_length must be >= 1, got {min_run_length}")

    meta = audio.metadata
    samples = audio.samples
    if meta.sample_format == SampleFormat.INT:
        bits = meta.bits_per_sample
        if bits is None:
            raise ValueError("INT audio requires bits_per_sample")
        pad = min(max(int(padded_bits), 0), bits - 1)
        effective = bits - pad
        pos = ((1 << (effective - 1)) - 1) << pad
        neg = -(1 << (effective - 1)) << pad
        mask = (samples >= pos) | (samples <= neg)
    else:
        mask = np.abs(samples) >= 1.0

    clipped_samples = 0
    clip_events = 0
    longest_run = 0
    for c in range(mask.shape[1]):
        runs = _run_lengths(mask[:, c])
        if runs.size == 0:
            continue
        longest_run = max(longest_run, int(runs.max()))
        qualifying = runs[runs >= min_run_length]
        clipped_samples += int(qualifying.sum())
        clip_events += int(qualifying.size)

    return ClippingReport(
        min_run_length=min_run_length,
        clipped_samples=clipped_samples,
        clip_events=clip_events,
        longest_run=longest_run,
    )


def analyze_loudness(
    audio: DecodedAudio, padded_bits: int = 0, min_run_length: int = 3
) -> LoudnessReport:
    """Run every loudness, peak, dynamics, and clipping measurement.

    ``padded_bits`` and ``min_run_length`` are forwarded to ``count_clipping``.
    Measurements that do not apply to the input (too short, too many channels,
    silence) come back as ``None`` in the report. Raises ``ValueError`` when
    ``min_run_length < 1``.
    """
    true_peak_dbtp, sample_peak_dbfs = true_peak(audio)
    score, per_channel = dr_score(audio)
    return LoudnessReport(
        integrated_lufs=integrated_loudness(audio),
        loudness_range_lu=loudness_range(audio),
        true_peak_dbtp=true_peak_dbtp,
        sample_peak_dbfs=sample_peak_dbfs,
        dr_score=score,
        dr_channels=per_channel,
        crest_factor_db=crest_factor(audio),
        clipping=count_clipping(audio, padded_bits, min_run_length),
    )
