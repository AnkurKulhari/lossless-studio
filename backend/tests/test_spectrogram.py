"""Tests for backend.dsp.spectrogram."""

from __future__ import annotations

import numpy as np
import pytest
from hypothesis import given
from hypothesis import strategies as st

from backend.dsp.models import DecodedAudio
from backend.dsp.spectrogram import SpectrogramData, compute_spectrogram
from backend.tests.strategies import sample_rates


@st.composite
def _spectrogram_case(draw: st.DrawFn) -> dict:
    """Draw audio plus ``compute_spectrogram`` arguments covering short and long signals."""
    n_fft = draw(st.sampled_from([256, 512, 1024, 2048, 4096, 8192]))
    # Lengths below n_fft exercise zero-padding; longer ones give several frames.
    n_samples = draw(
        st.one_of(
            st.integers(min_value=1, max_value=n_fft - 1),
            st.integers(min_value=n_fft, max_value=4 * n_fft),
        )
    )
    channels = draw(st.integers(min_value=1, max_value=3))
    amplitude = draw(st.sampled_from([0.0, 1e-6, 0.1, 1.0, 10.0]))  # silence .. beyond full scale
    seed = draw(st.integers(min_value=0, max_value=2**32 - 1))
    samples = np.random.default_rng(seed).standard_normal((n_samples, channels)) * amplitude
    return {
        "audio": DecodedAudio.from_pcm(samples, draw(sample_rates), None),
        "n_fft": n_fft,
        "max_time_bins": draw(st.one_of(st.integers(1, 6), st.integers(7, 2000))),
        "max_freq_bins": draw(st.one_of(st.integers(1, 20), st.integers(21, 6000))),
        "floor_db": draw(st.sampled_from([-1.0, -60.0, -120.0, -200.0])),
    }


@given(case=_spectrogram_case())
def test_spectrogram_shape_and_range(case: dict) -> None:
    """Feature: dsp-analysis-engine, Property 18: Spectrogram shape and range

    **Validates: Requirements 13.3, 13.4, 13.5, 13.6, 13.8**
    """
    audio = case["audio"]
    n_fft = case["n_fft"]
    floor_db = case["floor_db"]
    result = compute_spectrogram(
        audio,
        n_fft=n_fft,
        max_time_bins=case["max_time_bins"],
        max_freq_bins=case["max_freq_bins"],
        floor_db=floor_db,
    )

    n_samples = audio.metadata.frames
    hop = n_fft // 2
    n_frames = 1 + max(0, n_samples - n_fft + hop - 1) // hop
    rows = min(n_fft // 2 + 1, case["max_freq_bins"])
    cols = min(n_frames, case["max_time_bins"])

    assert result.db.shape == (rows, cols)
    assert np.all(np.isfinite(result.db))
    assert result.db.min() >= floor_db
    assert result.db.max() <= 0.0

    assert result.freq_edges_hz.shape == (rows + 1,)
    assert result.time_edges_s.shape == (cols + 1,)
    assert np.all(np.diff(result.freq_edges_hz) > 0)
    assert np.all(np.diff(result.time_edges_s) > 0)
    assert result.time_edges_s[-1] == n_samples / audio.metadata.sample_rate
    assert result.freq_edges_hz[0] == 0.0
    assert result.freq_edges_hz[-1] == audio.metadata.sample_rate / 2


def test_final_partial_hop_includes_tail_audio():
    samples = np.zeros(6000)
    samples[4300:] = 0.8
    spec = compute_spectrogram(DecodedAudio.from_pcm(samples, 44100, None))
    assert spec.db[:, 0].max() == spec.floor_db
    assert spec.db[:, -1].max() > -20
    assert spec.time_edges_s[-1] == len(samples) / 44100


def _make_audio(samples: np.ndarray, sample_rate: int, bits: int | None) -> DecodedAudio:
    """Build audio from float ``samples``, quantizing to native ints when ``bits`` is set."""
    if bits is None:
        return DecodedAudio.from_pcm(samples, sample_rate, None)
    scale = 2.0 ** (bits - 1)
    ints = np.clip(np.rint(samples * scale), -scale, scale - 1).astype(np.int32)
    return DecodedAudio.from_pcm(ints, sample_rate, bits)


@st.composite
def _channel_case(draw: st.DrawFn) -> dict:
    """Draw two independent channels (x, y) plus spectrogram arguments."""
    n_fft = draw(st.sampled_from([256, 512, 1024, 2048]))
    n_samples = draw(
        st.one_of(
            st.integers(min_value=1, max_value=n_fft - 1),
            st.integers(min_value=n_fft, max_value=4 * n_fft),
        )
    )
    amplitude = draw(st.sampled_from([0.0, 1e-4, 0.1, 0.9]))
    rng = np.random.default_rng(draw(st.integers(min_value=0, max_value=2**32 - 1)))
    return {
        "x": rng.standard_normal(n_samples) * amplitude,
        "y": rng.standard_normal(n_samples) * amplitude,
        "sample_rate": draw(sample_rates),
        "bits": draw(st.sampled_from([None, 16, 24])),
        "n_fft": n_fft,
        "max_time_bins": draw(st.one_of(st.integers(1, 6), st.integers(7, 2000))),
        "max_freq_bins": draw(st.one_of(st.integers(1, 20), st.integers(21, 6000))),
    }


@given(case=_channel_case())
def test_spectrogram_channel_combination(case: dict) -> None:
    """Feature: dsp-analysis-engine, Property 19: Spectrogram channel combination

    **Validates: Requirements 13.2**
    """
    options = {
        "n_fft": case["n_fft"],
        "max_time_bins": case["max_time_bins"],
        "max_freq_bins": case["max_freq_bins"],
    }
    rate, bits = case["sample_rate"], case["bits"]
    x, y = case["x"], case["y"]

    def spec(*channels: np.ndarray) -> np.ndarray:
        audio = _make_audio(np.stack(channels, axis=1), rate, bits)
        return compute_spectrogram(audio, **options).db

    mono = spec(x)
    # Stereo [x, x] averages two identical power values, which is exactly x's power.
    np.testing.assert_array_equal(spec(x, x), mono)
    # Averaging power is symmetric in the channels.
    np.testing.assert_array_equal(spec(x, y), spec(y, x))


@st.composite
def _tone_case(draw: st.DrawFn) -> dict:
    """Draw a sine in [200 Hz, 0.9 * Nyquist] with amplitude in [0.01, 1.0]."""
    n_fft = draw(st.sampled_from([1024, 2048, 4096]))
    sample_rate = draw(sample_rates)
    freq = draw(st.floats(min_value=200.0, max_value=0.9 * sample_rate / 2, allow_nan=False))
    amplitude = draw(st.floats(min_value=0.01, max_value=1.0, allow_nan=False))
    phase = draw(st.floats(min_value=0.0, max_value=2 * np.pi, allow_nan=False))
    # Several frames, so every column pools real frames and none is zero-padded.
    n_samples = draw(st.integers(min_value=2 * n_fft, max_value=4 * n_fft))
    return {
        "n_fft": n_fft,
        "sample_rate": sample_rate,
        "freq": freq,
        "amplitude": amplitude,
        "phase": phase,
        "n_samples": n_samples,
    }


@given(case=_tone_case())
def test_spectrogram_tone_localization(case: dict) -> None:
    """Feature: dsp-analysis-engine, Property 20: Spectrogram tone localization

    **Validates: Requirements 13.1**
    """
    n_fft, rate, freq, amp = case["n_fft"], case["sample_rate"], case["freq"], case["amplitude"]
    t = np.arange(case["n_samples"]) / rate
    samples = amp * np.sin(2 * np.pi * freq * t + case["phase"])
    audio = DecodedAudio.from_pcm(samples[:, None], rate, None)

    # One row per FFT bin, so each row's edges span exactly one bin.
    result = compute_spectrogram(
        audio, n_fft=n_fft, max_time_bins=1024, max_freq_bins=n_fft // 2 + 1
    )
    assert result.db.shape[0] == n_fft // 2 + 1

    bin_hz = rate / n_fft
    expected_db = 20.0 * np.log10(amp)
    peak_rows = np.argmax(result.db, axis=0)
    peak_db = result.db[peak_rows, np.arange(result.db.shape[1])]

    lower = result.freq_edges_hz[peak_rows]
    upper = result.freq_edges_hz[peak_rows + 1]
    assert np.all(lower - bin_hz <= freq)
    assert np.all(freq <= upper + bin_hz)
    assert np.all(peak_db >= expected_db - 1.5)
    assert np.all(peak_db <= expected_db + 0.1)


@st.composite
def _quantization_case(draw: st.DrawFn) -> SpectrogramData:
    """Draw a ``SpectrogramData`` whose ``db`` holds both endpoints plus random interior values."""
    floor_db = draw(
        st.one_of(
            st.sampled_from([-1.0, -60.0, -120.0, -200.0]),
            st.floats(min_value=-200.0, max_value=-0.5, allow_nan=False),
        )
    )
    rows = draw(st.integers(min_value=1, max_value=8))
    cols = draw(st.integers(min_value=2, max_value=16))  # >= 2 cells to hold both endpoints
    rng = np.random.default_rng(draw(st.integers(min_value=0, max_value=2**32 - 1)))
    db = rng.uniform(floor_db, 0.0, size=(rows, cols))
    # Values packed near each endpoint probe the rounding boundaries.
    near = rng.integers(0, 3, size=(rows, cols))
    db = np.where(near == 1, floor_db + rng.uniform(0.0, 0.05, size=db.shape), db)
    db = np.where(near == 2, -rng.uniform(0.0, 0.05, size=db.shape), db)
    db = np.clip(db, floor_db, 0.0)
    flat = db.reshape(-1)
    flat[0] = floor_db
    flat[-1] = 0.0
    return SpectrogramData(
        db=db.astype(np.float32),
        freq_edges_hz=np.arange(rows + 1, dtype=np.float64),
        time_edges_s=np.arange(cols + 1, dtype=np.float64),
        floor_db=floor_db,
        sample_rate=44100,
        n_fft=1024,
    )


@given(data=_quantization_case())
def test_uint8_quantization_monotone_with_fixed_endpoints(data: SpectrogramData) -> None:
    """Feature: dsp-analysis-engine, Property 21: uint8 quantization is monotone with fixed endpoints

    **Validates: Requirements 13.7**
    """
    pixels = data.to_uint8()
    assert pixels.dtype == np.uint8
    assert pixels.shape == data.db.shape

    # Non-decreasing in db: ordering the cells by db must order their pixel values.
    order = np.argsort(data.db.reshape(-1), kind="stable")
    assert np.all(np.diff(pixels.reshape(-1)[order].astype(np.int16)) >= 0)

    # Fixed endpoints: the floor maps to 0 and 0 dBFS maps to 255.
    assert np.all(pixels[data.db <= data.floor_db] == 0)
    assert np.all(pixels[data.db >= 0.0] == 255)
    assert pixels.min() == 0
    assert pixels.max() == 255


# --- Example and edge-case tests -------------------------------------------------------


def _tone_over_noise_audio(sample_rate: int, tone_hz: float) -> DecodedAudio:
    """Six seconds of a -6 dBFS tone over full-band white noise at about -40 dBFS RMS."""
    n_samples = 6 * sample_rate
    rng = np.random.default_rng(20)
    t = np.arange(n_samples) / sample_rate
    tone = 0.5 * np.sin(2 * np.pi * tone_hz * t)
    noise = 0.01 * rng.standard_normal(n_samples)
    return DecodedAudio.from_pcm((tone + noise)[:, None], sample_rate, None)


@pytest.mark.parametrize("sample_rate", [44100, 48000, 96000])
@pytest.mark.parametrize("max_freq_bins", [512, 2049])
def test_20khz_tone_over_noise_row_holds_column_maximum(
    sample_rate: int, max_freq_bins: int
) -> None:
    """Requirement 13.1: max-pooling keeps a narrow 20 kHz tone visible above broadband noise."""
    result = compute_spectrogram(
        _tone_over_noise_audio(sample_rate, 20000.0),
        n_fft=4096,
        max_freq_bins=max_freq_bins,
    )

    # The row whose frequency span contains 20 kHz.
    tone_row = int(np.searchsorted(result.freq_edges_hz, 20000.0, side="right")) - 1
    assert 0 <= tone_row < result.db.shape[0]
    assert result.freq_edges_hz[tone_row] <= 20000.0 < result.freq_edges_hz[tone_row + 1]

    assert np.all(np.argmax(result.db, axis=0) == tone_row)
    # The tone is at -6 dBFS; the noise floor is far lower.
    assert np.all(result.db[tone_row] > -10.0)
    # Rows near the tone see Hann main-lobe and side-lobe leakage, so compare only rows
    # at least eight FFT bins away from 20 kHz with the noise floor.
    bin_hz = sample_rate / 4096
    row_lo, row_hi = result.freq_edges_hz[:-1], result.freq_edges_hz[1:]
    far = (row_hi < 20000.0 - 8 * bin_hz) | (row_lo > 20000.0 + 8 * bin_hz)
    assert far.any()
    assert np.all(result.db[far].max(axis=0) < result.db[tone_row] - 20.0)


@pytest.mark.parametrize("n_fft", [100, 4095, 128, 0, -4096])
def test_invalid_n_fft_raises_value_error(n_fft: int) -> None:
    audio = DecodedAudio.from_pcm(np.zeros((8192, 1)), 44100, None)
    with pytest.raises(ValueError, match="n_fft"):
        compute_spectrogram(audio, n_fft=n_fft)


@pytest.mark.parametrize(
    ("kwargs", "name"),
    [
        ({"max_time_bins": 0}, "max_time_bins"),
        ({"max_freq_bins": 0}, "max_freq_bins"),
        ({"floor_db": 0.0}, "floor_db"),
        ({"floor_db": 10.0}, "floor_db"),
    ],
)
def test_invalid_bin_limits_and_floor_raise_value_error(kwargs: dict, name: str) -> None:
    audio = DecodedAudio.from_pcm(np.zeros((8192, 1)), 44100, None)
    with pytest.raises(ValueError, match=name):
        compute_spectrogram(audio, n_fft=1024, **kwargs)
