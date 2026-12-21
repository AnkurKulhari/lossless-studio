"""Downsampled dBFS spectrogram for Canvas rendering.

The STFT uses a periodic Hann window and an ``n_fft / 2`` hop, scaled by
``2 / sum(w)`` so a full-scale sine centered on a bin reads 0 dBFS. Channels are
combined by averaging power. Frames are max-pooled into at most ``max_time_bins``
columns and FFT bins into at most ``max_freq_bins`` rows, so narrow tones and
short transients stay visible. Row 0 is the lowest frequency.
"""

from __future__ import annotations

import base64
import math
from dataclasses import dataclass

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view
from scipy.signal.windows import hann

from backend.dsp.models import DecodedAudio

_MIN_N_FFT = 256
_POWER_EPSILON = 1e-30
# Upper bound on frames transformed at once; keeps the float64 working set small.
_FRAME_BATCH = 128


@dataclass(frozen=True)
class SpectrogramData:
    db: np.ndarray  # float32 (freq_rows, time_cols); row 0 = lowest frequency
    freq_edges_hz: np.ndarray  # (freq_rows + 1,)
    time_edges_s: np.ndarray  # (time_cols + 1,)
    floor_db: float
    sample_rate: int
    n_fft: int

    def to_uint8(self) -> np.ndarray:
        """Quantize ``db`` to uint8: ``floor_db`` -> 0, 0 dBFS -> 255, linear, rounded."""
        db = np.nan_to_num(
            self.db.astype(np.float64), nan=self.floor_db, posinf=0.0, neginf=self.floor_db
        )
        scaled = (np.clip(db, self.floor_db, 0.0) - self.floor_db) / (0.0 - self.floor_db)
        return np.rint(scaled * 255.0).astype(np.uint8)

    def to_dict(self) -> dict:
        """JSON-safe representation; ``data`` is base64 of the row-major uint8 bytes."""
        rows, cols = self.db.shape
        pixels = np.ascontiguousarray(self.to_uint8())
        return {
            "shape": [int(rows), int(cols)],
            "freq_edges_hz": [float(v) for v in self.freq_edges_hz],
            "time_edges_s": [float(v) for v in self.time_edges_s],
            "floor_db": float(self.floor_db),
            "sample_rate": int(self.sample_rate),
            "n_fft": int(self.n_fft),
            "data": base64.b64encode(pixels.tobytes(order="C")).decode("ascii"),
        }


def _validate(n_fft: int, max_time_bins: int, max_freq_bins: int, floor_db: float) -> None:
    if (
        isinstance(n_fft, bool)
        or not isinstance(n_fft, (int, np.integer))
        or n_fft < _MIN_N_FFT
        or n_fft & (n_fft - 1) != 0
    ):
        raise ValueError(f"n_fft must be a power of two >= {_MIN_N_FFT}, got {n_fft!r}")
    if max_time_bins < 1:
        raise ValueError(f"max_time_bins must be >= 1, got {max_time_bins}")
    if max_freq_bins < 1:
        raise ValueError(f"max_freq_bins must be >= 1, got {max_freq_bins}")
    if not (math.isfinite(floor_db) and floor_db < 0):
        raise ValueError(f"floor_db must be a finite negative number, got {floor_db}")


def compute_spectrogram(
    audio: DecodedAudio,
    *,
    n_fft: int = 4096,
    max_time_bins: int = 1024,
    max_freq_bins: int = 512,
    floor_db: float = -120.0,
) -> SpectrogramData:
    """Compute a max-pooled dBFS spectrogram with values clamped to ``[floor_db, 0]``.

    The result has ``min(n_fft // 2 + 1, max_freq_bins)`` rows and
    ``min(n_frames, max_time_bins)`` columns. Audio shorter than ``n_fft``
    samples is zero-padded to a single frame.

    Raises ``ValueError`` if ``n_fft`` is not a power of two >= 256,
    ``max_time_bins`` or ``max_freq_bins`` is below 1, or ``floor_db`` is not
    a finite negative number.
    """
    _validate(n_fft, max_time_bins, max_freq_bins, floor_db)
    n_fft = int(n_fft)
    floor_db = float(floor_db)
    sample_rate = audio.metadata.sample_rate

    hop = n_fft // 2
    window = hann(n_fft, sym=False)
    scale = 2.0 / float(window.sum())

    x = audio.float_samples
    if x.shape[0] < n_fft:
        x = np.pad(x, ((0, n_fft - x.shape[0]), (0, 0)))
    n_samples, n_channels = x.shape

    # Anchor the last full window at the end, including any partial hop.
    n_frames = 1 + (n_samples - n_fft + hop - 1) // hop
    starts = np.minimum(np.arange(n_frames) * hop, n_samples - n_fft)
    n_bins = n_fft // 2 + 1

    col_groups = np.array_split(np.arange(n_frames), min(n_frames, max_time_bins))
    row_groups = np.array_split(np.arange(n_bins), min(n_bins, max_freq_bins))
    row_starts = np.array([g[0] for g in row_groups])

    # Per-channel frame views: frame i starts at sample i * hop. No copy until windowed.
    channel_frames = [
        sliding_window_view(x[:, c], n_fft) for c in range(n_channels)
    ]

    power = np.empty((n_bins, len(col_groups)), dtype=np.float64)
    for col, group in enumerate(col_groups):
        first, stop = int(group[0]), int(group[-1]) + 1
        col_max = np.zeros(n_bins, dtype=np.float64)
        for lo in range(first, stop, _FRAME_BATCH):
            hi = min(lo + _FRAME_BATCH, stop)
            batch_power = np.zeros((hi - lo, n_bins), dtype=np.float64)
            for frames in channel_frames:
                chunk = frames[starts[lo:hi]] * window
                mag = np.abs(np.fft.rfft(chunk, axis=1)) * scale
                batch_power += mag * mag
            batch_power /= n_channels
            np.maximum(col_max, batch_power.max(axis=0), out=col_max)
        power[:, col] = col_max

    # Max-pool contiguous bins into rows.
    pooled = np.maximum.reduceat(power, row_starts, axis=0)

    with np.errstate(divide="ignore", invalid="ignore"):
        db = 10.0 * np.log10(pooled + _POWER_EPSILON)
    # NaN/inf input samples can yield non-finite power; keep the output finite.
    db = np.nan_to_num(db, nan=floor_db, posinf=0.0, neginf=floor_db)
    db = np.clip(db, floor_db, 0.0).astype(np.float32)

    # Bin-center convention: bin k covers [(k - 0.5), (k + 0.5)] * fs / n_fft,
    # clipped to [0, Nyquist].
    bin_hz = sample_rate / n_fft
    nyquist = sample_rate / 2.0
    boundaries = np.append(row_starts, n_bins).astype(np.float64)
    freq_edges = np.clip((boundaries - 0.5) * bin_hz, 0.0, nyquist)

    col_starts = starts[[g[0] for g in col_groups]]
    time_edges = np.append(col_starts, audio.samples.shape[0]) / sample_rate

    return SpectrogramData(
        db=db,
        freq_edges_hz=freq_edges,
        time_edges_s=time_edges,
        floor_db=floor_db,
        sample_rate=sample_rate,
        n_fft=n_fft,
    )
