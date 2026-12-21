"""Transcode detection: find the band-limit cliff left by lossy encoders.

This module implements configuration, report types, segment selection
(Requirements 10.1-10.3), per-Segment spectra and cliff detection
(Requirements 11.1-11.2), cutoff aggregation, the verdict logic, and upsample
detection for files above 48 kHz.

Files above 48 kHz get an extra check for CD-to-Hi-Res upsampling: audio
resampled from 44.1 or 48 kHz has no energy above the source Nyquist
(22.05 or 24 kHz), which the cliff search deliberately ignores because it lies
above the Antialias_Limit.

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
    recovery_fraction: float = 0.5  # the tail may recover up to this share of the drop
    plateau_db: float = 1.0  # drops within this of the maximum form one plateau
    antialias_max_hz: float = 20_900.0
    antialias_nyquist_ratio: float = 0.95
    cutoff_tolerance_hz: float = 300.0
    suspect_agreement: float = 0.6
    lossy_agreement: float = 0.8
    lossy_max_hz: float = 19_500.0
    scattered_agreement: float = 0.8  # share of Segments with a low Cliff, wherever each one falls
    scattered_percentile: float = 90.0  # the track cutoff is this percentile of those Cliffs
    full_confidence_drop_db: float = 50.0
    # Upsample detection (sample rates above ``upsample_min_fs``).
    upsample_min_fs: int = 48_000
    upsample_edges_hz: tuple[float, ...] = (24_000.0, 22_050.0)  # source Nyquists, highest first
    upsample_guard_hz: float = 450.0  # ultrasonic band starts this far above the edge (22.05 -> 22.5 kHz)
    audible_lo_hz: float = 1_000.0
    audible_hi_hz: float = 16_000.0
    shelf_lo_hz: float = 18_000.0  # sub-CD shelf is shelf_lo_hz .. edge
    empty_abs_dbfs: float = -105.0  # ultrasonic 95th-percentile bin power below this is empty ...
    empty_rel_db: float = 45.0  # ... or this far below the mean audible power
    upsample_drop_db: float = 25.0  # shelf mean minus ultrasonic 95th percentile at the edge
    upsample_near_hz: float = 2_000.0  # the first stretch above the guard must be empty too
    upsample_min_bins: int = 8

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

    @property
    def explanation(self) -> str | None:
        """Human-readable reason for an upsample verdict, else ``None``."""
        return upsample_explanation(self.verdict, self.cutoff_hz, self.nyquist_hz)

    def to_dict(self) -> dict[str, Any]:
        """JSON-safe dict: verdict as a string, segments as a list of dicts,
        non-finite floats as ``None``. ``explanation`` is only set for upsamples."""
        return {
            "verdict": self.verdict.value,
            "cutoff_hz": _json_safe(self.cutoff_hz),
            "confidence": _json_safe(self.confidence),
            "nyquist_hz": _json_safe(self.nyquist_hz),
            "agreement": _json_safe(self.agreement),
            "segments": [s.to_dict() for s in self.segments],
            "explanation": self.explanation,
        }


def upsample_explanation(verdict: Verdict | str, cutoff_hz: float | None, nyquist_hz: float | None) -> str | None:
    """Explanation for an upsample verdict, derived from persisted report fields.

    The cliff search never reports a cutoff at or above the Antialias_Limit
    (20.9 kHz at most), so a ``SUSPECTED_TRANSCODE`` cutoff of 22.05 or 24 kHz on a
    file whose Nyquist is above 24 kHz can only come from upsample detection.
    """
    if verdict != Verdict.SUSPECTED_TRANSCODE or cutoff_hz is None or nyquist_hz is None:
        return None
    if nyquist_hz <= 24_000.0:
        return None
    if cutoff_hz == 22_050.0:
        return "Upsampled from 44.1/48 kHz: no ultrasonic energy above 22.05 kHz"
    if cutoff_hz == 24_000.0:
        return "Upsampled from 44.1/48 kHz: no ultrasonic energy above 24 kHz"
    return None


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


def _segment_power(block: np.ndarray, config: TranscodeConfig) -> np.ndarray:
    """Linear power spectrum of one Segment, averaged over frames and channels.

    ``block`` has shape ``(samples, channels)`` (a 1-D array is treated as one
    channel). Hann-windowed ``n_fft``-point frames at a ``hop`` stride are
    transformed. Returns ``n_fft // 2 + 1`` values; bin ``k`` is at
    ``k * fs / n_fft`` Hz.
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
    return np.mean(spectra.real**2 + spectra.imag**2, axis=(0, 1))


def _spectrum_db(power: np.ndarray, config: TranscodeConfig) -> np.ndarray:
    return _moving_average(10.0 * np.log10(power + 1e-30), config.smoothing_bins)


def segment_spectrum(block: np.ndarray, config: TranscodeConfig = TranscodeConfig()) -> np.ndarray:
    """Smoothed dB power spectrum of one Segment (Requirement 11.1).

    The per-bin power (see ``_segment_power``) is converted to dB and smoothed
    with a ``smoothing_bins``-point moving average.
    """
    return _spectrum_db(_segment_power(block, config), config)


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
    above it to Nyquist is at most ``max(flatness_db, recovery_fraction * drop)``
    above the upper band median.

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
    # The tail must stay down. Decoded lossy audio has sparse low-level spikes
    # above the band limit, so allow the 90th percentile to recover up to
    # ``recovery_fraction`` of the drop (but never less than ``flatness_db``).
    allowed = max(config.flatness_db, config.recovery_fraction * drop)
    if tail.size == 0 or np.percentile(tail, 90) > upper_med[best] + allowed:
        return None, None
    return k * bin_hz, drop


@dataclass(frozen=True)
class UpsampleStats:
    """Band levels behind an upsample decision for one Segment, all in dBFS per bin.

    Levels are scaled so a full-scale sine reads 0 dBFS in its bin. ``*_db``
    band levels are the dB of the mean power over the band; ``ultra_p95_db`` is
    the 95th percentile of the ultrasonic bins.
    """

    edge_hz: float
    ultra_mean_db: float
    ultra_p95_db: float
    audible_db: float
    shelf_db: float
    edge_band_db: float

    @property
    def drop_db(self) -> float:
        """How far the ultrasonic band sits under the shelf just below the edge."""
        return min(self.shelf_db, self.edge_band_db) - self.ultra_p95_db


def _mean_power_db(power: np.ndarray, mask: np.ndarray, ref_db: float) -> float:
    return 10.0 * math.log10(float(np.mean(power[mask])) + 1e-30) - ref_db


def upsample_stats(
    power: np.ndarray, fs: float, config: TranscodeConfig = TranscodeConfig()
) -> list[UpsampleStats]:
    """Band statistics for each candidate source-Nyquist edge that fits below Nyquist.

    ``power`` is a linear per-bin power spectrum from ``_segment_power``.
    The ultrasonic band for an edge starts ``upsample_guard_hz`` above it
    (22.5 kHz for the 22.05 kHz edge) and runs to Nyquist. The audible band is
    ``audible_lo_hz`` to ``audible_hi_hz``; the sub-CD shelf is ``shelf_lo_hz``
    to just under the edge; the edge band is the last 900 Hz of the shelf.
    """
    bin_hz = fs / config.n_fft
    freqs = np.arange(power.shape[0]) * bin_hz
    # Peak-bin power of a full-scale sine under the Hann window.
    ref_db = 20.0 * math.log10(float(np.sum(hann(config.n_fft, sym=False))) / 2.0)
    audible = (freqs >= config.audible_lo_hz) & (freqs <= config.audible_hi_hz)
    if not audible.any():
        return []
    audible_db = _mean_power_db(power, audible, ref_db)
    db = 10.0 * np.log10(power + 1e-30) - ref_db

    out: list[UpsampleStats] = []
    for edge in config.upsample_edges_hz:
        start = edge + config.upsample_guard_hz
        ultra = freqs >= start
        shelf = (freqs >= config.shelf_lo_hz) & (freqs <= edge - config.guard_hz)
        edge_band = (freqs >= edge - 1_000.0) & (freqs <= edge - config.guard_hz)
        if min(int(ultra.sum()), int(shelf.sum()), int(edge_band.sum())) < config.upsample_min_bins:
            continue
        out.append(
            UpsampleStats(
                edge_hz=edge,
                ultra_mean_db=_mean_power_db(power, ultra, ref_db),
                ultra_p95_db=float(np.percentile(db[ultra], 95)),
                audible_db=audible_db,
                shelf_db=_mean_power_db(power, shelf, ref_db),
                edge_band_db=_mean_power_db(power, edge_band, ref_db),
            )
        )
    return out


def _ultrasonic_empty(level_db: float, audible_db: float, config: TranscodeConfig) -> bool:
    return level_db < config.empty_abs_dbfs or audible_db - level_db > config.empty_rel_db


def detect_segment_upsample(
    power: np.ndarray, fs: float, config: TranscodeConfig = TranscodeConfig()
) -> UpsampleStats | None:
    """Stats for the first edge with a sharp drop into an empty ultrasonic band, else ``None``.

    Candidate edges are tried in ``upsample_edges_hz`` order, highest first (24 kHz,
    then 22.05 kHz). A 48 kHz source rolls off between 22.5 and 24 kHz at a level
    that can still read as "empty" against the audible band, so the 22.05 kHz test
    alone would pass for it too. A 44.1 kHz source cannot pass the 24 kHz test,
    because the edge band just under 24 kHz is already empty and shows no drop.
    For an edge to qualify:

    * the ultrasonic band's 95th-percentile bin power and its mean power are each
      below ``empty_abs_dbfs`` or more than ``empty_rel_db`` under the audible band
      (the mean catches a few strong narrowband components that the percentile
      ignores);
    * so is the first ``upsample_near_hz`` above the guard (this matters at high
      sample rates, where a 48 kHz source's 22.5-24 kHz energy is under 5 % of
      the ultrasonic bins);
    * the shelf and the edge band sit at least ``upsample_drop_db`` above the
      ultrasonic 95th percentile.
    """
    bin_hz = fs / config.n_fft
    freqs = np.arange(power.shape[0]) * bin_hz
    ref_db = 20.0 * math.log10(float(np.sum(hann(config.n_fft, sym=False))) / 2.0)
    db = 10.0 * np.log10(power + 1e-30) - ref_db
    for st in upsample_stats(power, fs, config):
        start = st.edge_hz + config.upsample_guard_hz
        near = (freqs >= start) & (freqs <= start + config.upsample_near_hz)
        if int(near.sum()) < config.upsample_min_bins:
            continue
        near_p95 = float(np.percentile(db[near], 95))
        levels = (st.ultra_p95_db, st.ultra_mean_db, near_p95)
        if not all(_ultrasonic_empty(v, st.audible_db, config) for v in levels):
            continue
        if st.drop_db >= config.upsample_drop_db:
            return st
    return None


def _detect_upsample(
    chosen: list[_Candidate],
    powers: list[np.ndarray],
    fs: float,
    nyquist: float,
    seg_len: int,
    config: TranscodeConfig,
) -> TranscodeReport | None:
    """Track-level upsample verdict from per-Segment checks, or ``None``.

    Segments vote for an edge; the edge with the most votes wins and needs at
    least ``suspect_agreement`` of the analyzed Segments. Confidence is
    ``Agreement * median drop / full_confidence_drop_db`` clamped to [0, 1].
    """
    hits = [detect_segment_upsample(p, fs, config) for p in powers]
    best_edge, best_n = None, 0
    for edge in config.upsample_edges_hz:
        n = sum(h is not None and h.edge_hz == edge for h in hits)
        if n > best_n:
            best_edge, best_n = edge, n
    agreement = best_n / len(chosen)
    if best_edge is None or agreement < config.suspect_agreement:
        return None
    drops = [h.drop_db for h in hits if h is not None and h.edge_hz == best_edge]
    confidence = min(1.0, max(0.0, agreement * float(np.median(drops)) / config.full_confidence_drop_db))
    segments = tuple(
        SegmentResult(
            c.index * seg_len / fs,
            c.rms_dbfs,
            best_edge if h is not None and h.edge_hz == best_edge else None,
            h.drop_db if h is not None and h.edge_hz == best_edge else None,
        )
        for c, h in zip(chosen, hits)
    )
    return TranscodeReport(
        verdict=Verdict.SUSPECTED_TRANSCODE,
        cutoff_hz=best_edge,
        confidence=confidence,
        nyquist_hz=nyquist,
        agreement=agreement,
        segments=segments,
    )


def _scattered_cliffs(
    evidence: list[SegmentResult], n_segments: int, config: TranscodeConfig
) -> tuple[float, float, float] | None:
    """Detect a lossy encode whose Cliff moves from Segment to Segment.

    Lossy encoders drop bandwidth on quiet or sparse passages, so a real MP3
    decode has a hard low-pass near the encoder's limit (about 16 kHz at
    128 kbps) in some Segments and a lower one in others. The Cliffs then never
    cluster within ``cutoff_tolerance_hz``. This accepts them when at least
    ``scattered_agreement`` of the analyzed Segments have a Cliff and every one
    lies at or below ``lossy_max_hz``; a single high Cliff means the band limit
    is not clearly an encoder's.

    Returns ``(cutoff_hz, agreement, confidence)`` or ``None``. The cutoff is the
    ``scattered_percentile`` of the Cliffs (the encoder's limit, not its
    quietest-passage dips). Agreement is the share of Segments with a Cliff, and
    confidence is ``Agreement * median drop / full_confidence_drop_db`` clamped to [0, 1].
    """
    agreement = len(evidence) / n_segments
    if not evidence or agreement < config.scattered_agreement:
        return None
    cliffs = [s.cliff_hz for s in evidence]
    if max(cliffs) > config.lossy_max_hz:
        return None
    cutoff = float(np.percentile(cliffs, config.scattered_percentile))
    median_drop = float(np.median([s.drop_db for s in evidence]))
    confidence = min(1.0, max(0.0, agreement * median_drop / config.full_confidence_drop_db))
    return cutoff, agreement, confidence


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
    * When the Cliffs do not cluster (Agreement below ``suspect_agreement``) but
      ``scattered_agreement`` of the Segments have a Cliff, all at or below
      ``lossy_max_hz``, the verdict is ``LOSSY_SOURCE`` (see ``_scattered_cliffs``).
    * Otherwise Agreement below ``suspect_agreement`` gives ``AUTHENTIC_LOSSLESS`` with
      no cutoff and confidence ``1 - Agreement``. Otherwise the verdict is
      ``LOSSY_SOURCE`` (Agreement at least ``lossy_agreement`` and cutoff at
      most ``lossy_max_hz``) or ``SUSPECTED_TRANSCODE``, with confidence
      ``Agreement * median agreeing drop / full_confidence_drop_db`` clamped
      to [0, 1].

    For sample rates above ``upsample_min_fs`` that would otherwise be
    ``AUTHENTIC_LOSSLESS``, an upsample check follows (see
    ``detect_segment_upsample``). Segments in agreement give
    ``SUSPECTED_TRANSCODE`` with ``cutoff_hz`` 22050 or 24000.
    """
    fs = audio.metadata.sample_rate
    nyquist = fs / 2.0
    seg_len = config.segment_samples
    x = audio.float_samples

    chosen = _select_segments(x, config)
    if len(chosen) < config.min_segments or nyquist - config.search_margin_hz < config.search_min_hz:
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
    powers: list[np.ndarray] = []
    for c in chosen:
        block = x[c.index * seg_len : (c.index + 1) * seg_len]
        power = _segment_power(block, config)
        powers.append(power)
        cliff_hz, drop_db = find_cliff(_spectrum_db(power, config), bin_hz, config)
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
        scattered = _scattered_cliffs(evidence, len(segments), config)
        if scattered is not None:
            cutoff, agreement, confidence = scattered
            return TranscodeReport(
                verdict=Verdict.LOSSY_SOURCE,
                cutoff_hz=cutoff,
                confidence=confidence,
                nyquist_hz=nyquist,
                agreement=agreement,
                segments=tuple(segments),
            )
        # No band limit below the Antialias_Limit. Above 48 kHz, look for the
        # tell-tale edge of a 44.1/48 kHz source resampled into a Hi-Res container.
        if fs > config.upsample_min_fs:
            upsampled = _detect_upsample(chosen, powers, fs, nyquist, seg_len, config)
            if upsampled is not None:
                return upsampled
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
