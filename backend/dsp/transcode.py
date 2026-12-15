"""Transcode detection: find the band-limit cliff left by lossy encoders.

This module currently implements configuration, report types, segment
selection (Requirements 10.1-10.3), and per-Segment spectra and cliff
detection (Requirements 11.1-11.2). Cutoff aggregation and the verdict logic
are added by a later task.

Audio is divided into non-overlapping Segments of
``n_fft + (frames_per_segment - 1) * hop`` samples. Up to ``max_segments`` of
the loudest ones are analyzed, considering only Segments whose RMS level is at
least ``min_segment_rms_dbfs``. When fewer than ``min_segments`` qualify, the
result is ``INCONCLUSIVE``.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from enum import StrEnum
from typing import Any

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view
from scipy.signal.windows import hann

from backend.dsp.models import DecodedAudio, _json_safe


class Verdict(StrEnum):
    AUTHENTIC_LOSSLESS = "AUTHENTIC_LOSSLESS"
    SUSPECTED_TRANSCODE = "SUSPECTED_TRANSCODE"
    LOSSY_SOURCE = "LOSSY_SOURCE"
    INCONCLUSIVE = "INCONCLUSIVE"


@dataclass(frozen=True)
class TranscodeConfig:
    n_fft: int = 4096
    hop: int = 2048
    frames_per_segment: int = 16
    max_segments: int = 8
    min_segments: int = 5
    min_segment_rms_dbfs: float = -50.0
    smoothing_bins: int = 9
    search_min_hz: float = 11_000.0
    search_margin_hz: float = 600.0  # search stops at Nyquist - margin
    band_hz: float = 1_500.0
    guard_hz: float = 100.0
    cliff_db: float = 25.0
    flatness_db: float = 6.0
    plateau_db: float = 1.0  # drops within this of the maximum form one plateau
    antialias_max_hz: float = 20_900.0
    antialias_nyquist_ratio: float = 0.95
    cutoff_tolerance_hz: float = 300.0
    suspect_agreement: float = 0.6
    lossy_agreement: float = 0.8
    lossy_max_hz: float = 19_500.0
    full_confidence_drop_db: float = 50.0

    def __post_init__(self) -> None:
        for name in ("n_fft", "hop", "frames_per_segment", "max_segments", "min_segments"):
            if getattr(self, name) < 1:
                raise ValueError(f"{name} must be at least 1, got {getattr(self, name)}")

    @property
    def segment_samples(self) -> int:
        """Length of one Segment in samples."""
        return self.n_fft + (self.frames_per_segment - 1) * self.hop


@dataclass(frozen=True)
class SegmentResult:
    start_s: float
    rms_dbfs: float
    cliff_hz: float | None
    drop_db: float | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "start_s": _json_safe(self.start_s),
            "rms_dbfs": _json_safe(self.rms_dbfs),
            "cliff_hz": _json_safe(self.cliff_hz),
            "drop_db": _json_safe(self.drop_db),
        }


@dataclass(frozen=True)
class TranscodeReport:
    verdict: Verdict
    cutoff_hz: float | None
    confidence: float
    nyquist_hz: float
    agreement: float
    segments: tuple[SegmentResult, ...]

    def to_dict(self) -> dict[str, Any]:
        """JSON-safe dict: verdict as a string, segments as a list of dicts,
        non-finite floats as ``None``."""
        return {
            "verdict": self.verdict.value,
            "cutoff_hz": _json_safe(self.cutoff_hz),
            "confidence": _json_safe(self.confidence),
            "nyquist_hz": _json_safe(self.nyquist_hz),
            "agreement": _json_safe(self.agreement),
            "segments": [s.to_dict() for s in self.segments],
        }


@dataclass(frozen=True)
class _Candidate:
    index: int  # segment index; start sample is index * segment_samples
    rms_dbfs: float


def _select_segments(x: np.ndarray, config: TranscodeConfig) -> list[_Candidate]:
    """Pick up to ``max_segments`` loudest qualifying Segments.

    ``x`` has shape ``(frames, channels)``. A Segment qualifies when its RMS
    level over all channels is at least ``min_segment_rms_dbfs``. The result is
    ordered by start time. A trailing partial Segment is ignored.
    """
    seg_len = config.segment_samples
    n_candidates = x.shape[0] // seg_len
    qualifying: list[_Candidate] = []
    for i in range(n_candidates):
        block = x[i * seg_len : (i + 1) * seg_len]
        mean_sq = float(np.mean(np.square(block, dtype=np.float64)))
        if not math.isfinite(mean_sq) or mean_sq <= 0.0:
            continue  # silent (or invalid) segments never qualify
        rms_db = 10.0 * math.log10(mean_sq)
        if rms_db >= config.min_segment_rms_dbfs:
            qualifying.append(_Candidate(i, rms_db))
    # Loudest first; ties broken by earlier start so the choice is deterministic.
    qualifying.sort(key=lambda c: (-c.rms_dbfs, c.index))
    chosen = qualifying[: config.max_segments]
    chosen.sort(key=lambda c: c.index)
    return chosen


def segment_spectrum(block: np.ndarray, config: TranscodeConfig = TranscodeConfig()) -> np.ndarray:
    """Smoothed dB power spectrum of one Segment (Requirement 11.1).

    ``block`` has shape ``(samples, channels)`` (a 1-D array is treated as one
    channel). Hann-windowed ``n_fft``-point frames at a ``hop`` stride are
    transformed, their power is averaged over frames and channels, converted
    to dB, and smoothed with a ``smoothing_bins``-point moving average.
    Returns ``n_fft // 2 + 1`` values; bin ``k`` is at ``k * fs / n_fft`` Hz.
    """
    x = np.asarray(block, dtype=np.float64)
    if x.ndim == 1:
        x = x[:, None]
    if x.shape[0] < config.n_fft:
        raise ValueError(f"block has {x.shape[0]} samples, need at least n_fft={config.n_fft}")
    # (frames, channels, n_fft) view; frames start every ``hop`` samples.
    frames = sliding_window_view(x, config.n_fft, axis=0)[:: config.hop]
    window = hann(config.n_fft, sym=False)
    spectra = np.fft.rfft(frames * window, axis=-1)
    power = np.mean(spectra.real**2 + spectra.imag**2, axis=(0, 1))
    db = 10.0 * np.log10(power + 1e-30)
    return _moving_average(db, config.smoothing_bins)


def _moving_average(values: np.ndarray, width: int) -> np.ndarray:
    """Centered moving average; edges are padded by repeating the end values."""
    if width <= 1:
        return values.copy()
    left = width // 2
    right = width - 1 - left
    padded = np.pad(values, (left, right), mode="edge")
    kernel = np.full(width, 1.0 / width)
    return np.convolve(padded, kernel, mode="valid")


def find_cliff(
    spectrum_db: np.ndarray,
    bin_hz: float,
    config: TranscodeConfig = TranscodeConfig(),
) -> tuple[float, float] | tuple[None, None]:
    """Locate the Cliff in a smoothed dB spectrum (Requirement 11.2).

    For every bin ``k`` with frequency in ``[search_min_hz, nyquist -
    search_margin_hz]``, the drop is the median of the ``band_hz`` band below
    (ending ``guard_hz`` under the bin) minus the median of the ``band_hz``
    band above (starting ``guard_hz`` over the bin, clipped at Nyquist). The
    bin with the largest drop is accepted when the drop is at least
    ``cliff_db`` and the 90th percentile of the spectrum from ``guard_hz``
    above it to Nyquist is at most ``flatness_db`` above the upper band median.

    Returns ``(cliff_hz, drop_db)``, or ``(None, None)`` when there is no Cliff.
    """
    s = np.asarray(spectrum_db, dtype=np.float64)
    n = s.shape[0]
    nyquist = (n - 1) * bin_hz
    guard = max(1, round(config.guard_hz / bin_hz))
    band = max(guard + 1, round(config.band_hz / bin_hz))
    width = band - guard  # bins per band window

    k_lo = max(band, math.ceil(config.search_min_hz / bin_hz))
    k_hi = min(n - 1, math.floor((nyquist - config.search_margin_hz) / bin_hz))
    if k_hi < k_lo or n < width:
        return None, None
    ks = np.arange(k_lo, k_hi + 1)

    # Lower band S[k-band : k-guard] and upper band S[k+guard : k+band]; the
    # upper band is NaN-padded past Nyquist so every window has equal length.
    lower = sliding_window_view(s, width)[ks - band]
    padded = np.concatenate([s, np.full(width, np.nan)])
    upper = sliding_window_view(padded, width)[ks + guard]
    lower_med = np.median(lower, axis=1)
    upper_med = np.nanmedian(upper, axis=1)
    drops = lower_med - upper_med
    if not np.isfinite(drops).any():
        return None, None

    finite_drops = np.where(np.isfinite(drops), drops, -np.inf)
    peak = int(np.argmax(finite_drops))
    # Median-based drops form a plateau about ``band_hz`` wide around a sharp
    # band limit (the medians only change once half of a band has crossed it).
    # Report the middle of the plateau around the maximum so the Cliff lands on
    # the band limit instead of at a noise-determined spot on the plateau.
    near_max = finite_drops >= finite_drops[peak] - config.plateau_db
    first = peak
    while first > 0 and near_max[first - 1]:
        first -= 1
    last = peak
    while last < near_max.size - 1 and near_max[last + 1]:
        last += 1
    best = (first + last) // 2
    drop = float(drops[best])
    k = int(ks[best])
    if drop < config.cliff_db:
        return None, None
    tail = s[k + guard :]
    if tail.size == 0 or np.percentile(tail, 90) > upper_med[best] + config.flatness_db:
        return None, None
    return k * bin_hz, drop


def detect_transcode(
    audio: DecodedAudio, config: TranscodeConfig = TranscodeConfig()
) -> TranscodeReport:
    """Classify ``audio`` as authentic lossless or lossy-derived.

    Selects the loudest Segments (Requirements 10.1-10.3), finds each
    Segment's Cliff (11.1-11.2), and aggregates them (11.3, 12.1-12.6):

    * Lossy_Evidence is a Cliff below the Antialias_Limit.
    * The track cutoff is the median Lossy_Evidence Cliff; Agreement is the
      share of analyzed Segments whose Cliff is within ``cutoff_tolerance_hz``
      of it.
    * Agreement below ``suspect_agreement`` gives ``AUTHENTIC_LOSSLESS`` with
      no cutoff and confidence ``1 - Agreement``. Otherwise the verdict is
      ``LOSSY_SOURCE`` (Agreement at least ``lossy_agreement`` and cutoff at
      most ``lossy_max_hz``) or ``SUSPECTED_TRANSCODE``, with confidence
      ``Agreement * median agreeing drop / full_confidence_drop_db`` clamped
      to [0, 1].
    """
    fs = audio.metadata.sample_rate
    nyquist = fs / 2.0
    seg_len = config.segment_samples
    x = audio.float_samples

    chosen = _select_segments(x, config)
    if len(chosen) < config.min_segments:
        return TranscodeReport(
            verdict=Verdict.INCONCLUSIVE,
            cutoff_hz=None,
            confidence=0.0,
            nyquist_hz=nyquist,
            agreement=0.0,
            segments=tuple(
                SegmentResult(c.index * seg_len / fs, c.rms_dbfs, None, None) for c in chosen
            ),
        )

    bin_hz = fs / config.n_fft
    segments: list[SegmentResult] = []
    for c in chosen:
        block = x[c.index * seg_len : (c.index + 1) * seg_len]
        cliff_hz, drop_db = find_cliff(segment_spectrum(block, config), bin_hz, config)
        segments.append(SegmentResult(c.index * seg_len / fs, c.rms_dbfs, cliff_hz, drop_db))

    antialias_limit = min(config.antialias_max_hz, config.antialias_nyquist_ratio * nyquist)
    evidence = [
        s for s in segments if s.cliff_hz is not None and s.drop_db is not None and s.cliff_hz < antialias_limit
    ]

    agreement = 0.0
    cutoff: float | None = None
    agreeing: list[SegmentResult] = []
    if evidence:
        cutoff = float(np.median([s.cliff_hz for s in evidence]))
        agreeing = [s for s in evidence if abs(s.cliff_hz - cutoff) <= config.cutoff_tolerance_hz]
        agreement = min(1.0, len(agreeing) / len(segments))

    if cutoff is None or agreement < config.suspect_agreement:
        return TranscodeReport(
            verdict=Verdict.AUTHENTIC_LOSSLESS,
            cutoff_hz=None,
            confidence=min(1.0, max(0.0, 1.0 - agreement)),
            nyquist_hz=nyquist,
            agreement=agreement,
            segments=tuple(segments),
        )

    median_drop = float(np.median([s.drop_db for s in agreeing]))
    confidence = min(1.0, max(0.0, agreement * median_drop / config.full_confidence_drop_db))
    lossy = agreement >= config.lossy_agreement and cutoff <= config.lossy_max_hz
    return TranscodeReport(
        verdict=Verdict.LOSSY_SOURCE if lossy else Verdict.SUSPECTED_TRANSCODE,
        cutoff_hz=cutoff,
        confidence=confidence,
        nyquist_hz=nyquist,
        agreement=agreement,
        segments=tuple(segments),
    )
