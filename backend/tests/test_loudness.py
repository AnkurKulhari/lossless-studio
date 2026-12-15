"""Tests for backend.dsp.loudness."""
from __future__ import annotations

import numpy as np
import pyloudnorm
import pytest
from hypothesis import assume, given
from hypothesis import strategies as st
from hypothesis.extra.numpy import arrays

from backend.dsp.loudness import (
    analyze_loudness,
    count_clipping,
    crest_factor,
    dr_score,
    integrated_loudness,
    k_weight,
    loudness_range,
    true_peak,
)
from backend.dsp.models import DecodedAudio
from backend.tests.signals import quantize, sine, white_noise
from backend.tests.strategies import sample_rates


@given(
    fs=st.sampled_from([44100, 48000]),
    seconds=st.floats(min_value=4.0, max_value=8.0),
    rms_dbfs=st.floats(min_value=-40.0, max_value=-10.0),
    channels=st.integers(min_value=1, max_value=2),
    seed=st.integers(min_value=0, max_value=2**32 - 1),
    gain_db=st.floats(min_value=-20.0, max_value=0.0),
)
def test_loudness_gain_shift(
    fs: int, seconds: float, rms_dbfs: float, channels: int, seed: int, gain_db: float
) -> None:
    """Feature: dsp-analysis-engine, Property 7: Loudness gain shift

    Applying gain g to noise shifts integrated loudness by g +/- 0.05 LU and
    changes loudness range by at most 0.1 LU.

    **Validates: Requirements 6.1, 6.3**
    """
    noise = white_noise(seconds, fs, rms_dbfs=rms_dbfs, seed=seed, channels=channels)
    base = DecodedAudio.from_pcm(noise, fs, None)
    base_lufs = integrated_loudness(base)
    assume(base_lufs is not None and base_lufs > -50.0)
    assert base_lufs is not None
    assume(base_lufs + gain_db > -60.0)

    scaled = DecodedAudio.from_pcm(noise * 10.0 ** (gain_db / 20.0), fs, None)
    scaled_lufs = integrated_loudness(scaled)
    assert scaled_lufs is not None
    assert abs((scaled_lufs - base_lufs) - gain_db) <= 0.05

    base_lra = loudness_range(base)
    scaled_lra = loudness_range(scaled)
    assert base_lra is not None
    assert scaled_lra is not None
    assert abs(scaled_lra - base_lra) <= 0.1


@given(
    fs=st.sampled_from([44100, 48000]),
    seconds=st.floats(min_value=4.0, max_value=8.0),
    rms_dbfs=st.floats(min_value=-40.0, max_value=-10.0),
    channels=st.integers(min_value=1, max_value=2),
    seed=st.integers(min_value=0, max_value=2**32 - 1),
)
def test_k_weighting_agrees_with_pyloudnorm(
    fs: int, seconds: float, rms_dbfs: float, channels: int, seed: int
) -> None:
    """Feature: dsp-analysis-engine, Property 8: K-weighting agrees with pyloudnorm
    For stationary noise of 4-8 s at 44.1 or 48 kHz, the ungated mean of the
    in-house K-weighted power, as -0.691 + 10*log10(...), is within 0.1 LU of
    the pyloudnorm integrated loudness.
    **Validates: Requirements 6.3**
    """
    noise = white_noise(seconds, fs, rms_dbfs=rms_dbfs, seed=seed, channels=channels)
    audio = DecodedAudio.from_pcm(noise, fs, None)
    x = audio.float_samples.astype(np.float64)

    weighted = k_weight(x, fs)
    # Front channels carry unit weight, so the power is the per-channel sum.
    power = float(np.sum(np.mean(weighted * weighted, axis=0)))
    in_house = -0.691 + 10.0 * np.log10(power)

    reference = pyloudnorm.Meter(fs).integrated_loudness(x)
    assert np.isfinite(reference)
    assert abs(in_house - reference) <= 0.1


@given(
    fs=st.sampled_from([44100, 48000]),
    loud_dbfs=st.floats(min_value=-30.0, max_value=-6.0),
    diff_db=st.floats(min_value=2.0, max_value=15.0),
    loud_first=st.booleans(),
)
def test_two_level_loudness_range(
    fs: int, loud_dbfs: float, diff_db: float, loud_first: bool
) -> None:
    """Feature: dsp-analysis-engine, Property 9: Two-level loudness range

    A 997 Hz sine held for 10 s at each of two levels differing by d dB, with d
    in [2, 15], has a loudness range of d +/- 1 LU. Levels stay above the -70
    LUFS absolute gate and the quieter level stays within the -20 LU relative
    gate, since d <= 15 dB.

    **Validates: Requirements 6.3**
    """
    loud = sine(997.0, 10.0 ** (loud_dbfs / 20.0), 10.0, fs)
    quiet = sine(997.0, 10.0 ** ((loud_dbfs - diff_db) / 20.0), 10.0, fs)
    pcm = np.concatenate((loud, quiet) if loud_first else (quiet, loud), axis=0)
    audio = DecodedAudio.from_pcm(pcm, fs, None)

    lra = loudness_range(audio)
    assert lra is not None
    assert abs(lra - diff_db) <= 1.0


@st.composite
def _non_silent_pcm(draw: st.DrawFn) -> tuple[np.ndarray, int]:
    """Float PCM in [-1, 1] with at least one clearly non-zero sample, plus its rate."""
    fs = draw(sample_rates)
    channels = draw(st.integers(min_value=1, max_value=2))
    frames = draw(st.integers(min_value=1, max_value=2048))
    x = draw(
        arrays(
            dtype=np.float64,
            shape=(frames, channels),
            elements=st.floats(
                min_value=-1.0, max_value=1.0, allow_nan=False, allow_subnormal=False
            ),
        )
    )
    row = draw(st.integers(min_value=0, max_value=frames - 1))
    col = draw(st.integers(min_value=0, max_value=channels - 1))
    magnitude = draw(st.floats(min_value=1e-4, max_value=1.0))
    x[row, col] = magnitude if draw(st.booleans()) else -magnitude
    return x, fs


@given(case=_non_silent_pcm())
def test_true_peak_not_below_sample_peak(case: tuple[np.ndarray, int]) -> None:
    """Feature: dsp-analysis-engine, Property 10: True peak bounds

    For any non-silent signal, the true peak in dBTP is at least the sample
    peak in dBFS.

    **Validates: Requirements 7.2, 7.3**
    """
    pcm, fs = case
    audio = DecodedAudio.from_pcm(pcm, fs, None)

    tp, sp = true_peak(audio)
    assert tp is not None
    assert sp is not None
    assert tp >= sp


@st.composite
def _sine_case(draw: st.DrawFn) -> tuple[int, float, float, float]:
    fs = draw(sample_rates)
    freq = draw(st.floats(min_value=100.0, max_value=0.4 * fs))
    amp = draw(st.floats(min_value=0.05, max_value=0.9))
    phase = draw(st.floats(min_value=0.0, max_value=2.0 * np.pi))
    return fs, freq, amp, phase


@given(case=_sine_case())
def test_true_peak_of_sine_matches_amplitude(case: tuple[int, float, float, float]) -> None:
    """Feature: dsp-analysis-engine, Property 10: True peak bounds

    For a sine with frequency in [100 Hz, 0.4*fs], random phase, and amplitude
    A <= 0.9, the true peak is within 0.5 dB of 20*log10(A).

    **Validates: Requirements 7.2, 7.3**
    """
    fs, freq, amp, phase = case
    tone = sine(freq, amp, 0.25, fs, phase=phase)
    # A tone cut off at a non-zero value looks like a step to the oversampling
    # filter (zero padding outside the file), which adds Gibbs overshoot of
    # about 1 dB at the last samples. Fade the first and last 10 ms so the
    # property measures the sine itself; the sine's full-amplitude middle is
    # untouched.
    ramp = np.hanning(2 * int(0.01 * fs))
    half = ramp.shape[0] // 2
    window = np.ones(tone.shape[0])
    window[:half] = ramp[:half]
    window[-half:] = ramp[half:]
    audio = DecodedAudio.from_pcm(tone * window[:, np.newaxis], fs, None)

    tp, sp = true_peak(audio)
    assert tp is not None
    assert sp is not None
    assert tp >= sp
    assert abs(tp - 20.0 * np.log10(amp)) <= 0.5


@st.composite
def _dr_gain_case(draw: st.DrawFn) -> tuple[np.ndarray, np.ndarray, int]:
    """A non-silent 6-12 s signal, a gained copy that stays below full scale, and the rate.

    The signal is white noise whose level steps every second, so the blocks
    differ in RMS and peak. The gain ranges from -30 dB up to the headroom left
    before the loudest sample would reach full scale.
    """
    fs = draw(st.sampled_from([8000, 44100, 48000]))
    seconds = draw(st.floats(min_value=6.0, max_value=12.0))
    channels = draw(st.integers(min_value=1, max_value=2))
    seed = draw(st.integers(min_value=0, max_value=2**32 - 1))
    rms_dbfs = draw(st.floats(min_value=-50.0, max_value=-20.0))
    steps = draw(st.lists(st.floats(min_value=-12.0, max_value=0.0), min_size=12, max_size=12))

    noise = white_noise(seconds, fs, rms_dbfs=rms_dbfs, seed=seed, channels=channels)
    second_idx = np.arange(noise.shape[0]) // fs
    envelope = 10.0 ** (np.asarray(steps)[second_idx] / 20.0)
    pcm = noise * envelope[:, np.newaxis]

    peak = float(np.max(np.abs(pcm)))
    assume(peak > 0.0)
    max_gain_db = -20.0 * np.log10(peak) - 0.1  # leaves a peak of at most 0.989
    fraction = draw(st.floats(min_value=0.0, max_value=1.0))
    gain_db = -30.0 + fraction * (max_gain_db + 30.0)
    return pcm, pcm * 10.0 ** (gain_db / 20.0), fs


@given(case=_dr_gain_case())
def test_dr_score_gain_invariance(case: tuple[np.ndarray, np.ndarray, int]) -> None:
    """Feature: dsp-analysis-engine, Property 11: DR score gain invariance

    For any non-silent signal of 6-12 s and any gain that keeps every sample
    below full scale, each per-channel DR value changes by less than 0.01 dB.

    **Validates: Requirements 8.1, 8.2**
    """
    pcm, scaled_pcm, fs = case
    _, base_channels = dr_score(DecodedAudio.from_pcm(pcm, fs, None))
    _, scaled_channels = dr_score(DecodedAudio.from_pcm(scaled_pcm, fs, None))

    assert len(base_channels) == len(scaled_channels) == pcm.shape[1]
    for before, after in zip(base_channels, scaled_channels, strict=True):
        assert before is not None
        assert after is not None
        assert abs(after - before) < 0.01


@st.composite
def _clipping_case(
    draw: st.DrawFn,
) -> tuple[np.ndarray, int, int, int, list[list[int]]]:
    """Integer PCM with injected full-scale runs, plus the expected run lengths.

    Returns ``(pcm, bits, padded_bits, min_run_length, runs_per_channel)``. The
    base signal is a multiple of ``2**p`` strictly below full scale for the
    effective depth ``e = bits - p``. Full-scale runs of one sign each are
    placed with at least one base sample between neighbours, so no two runs
    merge, and ``runs_per_channel`` lists each channel's run lengths.
    """
    bits = draw(st.sampled_from([8, 16, 24, 32]))
    pad = draw(st.integers(min_value=0, max_value=bits - 2))
    effective = bits - pad
    channels = draw(st.integers(min_value=1, max_value=2))
    min_run_length = draw(st.integers(min_value=1, max_value=6))
    seed = draw(st.integers(min_value=0, max_value=2**32 - 1))
    rng = np.random.default_rng(seed)

    pos = ((1 << (effective - 1)) - 1) << pad
    neg = -(1 << (effective - 1)) << pad
    # Base values k * 2**pad with k in [-2**(e-1) + 1, 2**(e-1) - 2].
    k_lo = -(1 << (effective - 1)) + 1
    k_hi = (1 << (effective - 1)) - 2

    layouts = []
    for _ in range(channels):
        n_runs = draw(st.integers(min_value=0, max_value=5))
        lengths = draw(st.lists(st.integers(1, 8), min_size=n_runs, max_size=n_runs))
        signs = draw(st.lists(st.booleans(), min_size=n_runs, max_size=n_runs))
        lead = draw(st.integers(min_value=0, max_value=5))
        gaps = draw(st.lists(st.integers(1, 5), min_size=n_runs, max_size=n_runs))
        layouts.append((lengths, signs, lead, gaps))

    # gaps[i] follows run i (so every neighbouring pair is separated); the last
    # one is the trailing gap, which may be as short as one sample.
    frames = max(
        1 + lead + sum(lengths) + sum(gaps) for lengths, _, lead, gaps in layouts
    )
    pcm = np.zeros((frames, channels), dtype=np.int64)
    for c, (lengths, signs, lead, gaps) in enumerate(layouts):
        pcm[:, c] = rng.integers(k_lo, k_hi + 1, size=frames, dtype=np.int64) << pad
        pos_i = lead
        for length, positive, gap in zip(lengths, signs, gaps, strict=True):
            pcm[pos_i : pos_i + length, c] = pos if positive else neg
            pos_i += length + gap

    return pcm, bits, pad, min_run_length, [list(lay[0]) for lay in layouts]


@given(case=_clipping_case())
def test_clipping_run_counting(case: tuple[np.ndarray, int, int, int, list[list[int]]]) -> None:
    """Feature: dsp-analysis-engine, Property 12: Clipping run counting

    For integer signals below full scale with separated full-scale runs of
    random length and sign injected at random padding p, the clipped sample
    count is the total length of runs of at least ``min_run_length``, the clip
    event count is the number of such runs, and the longest run covers runs of
    any length (zero when none were injected).

    **Validates: Requirements 9.1, 9.2, 9.3, 9.4, 9.5**
    """
    pcm, bits, pad, min_run_length, runs = case
    assert np.all(pcm % (1 << pad) == 0)

    audio = DecodedAudio.from_pcm(pcm, 44100, bits)
    report = count_clipping(audio, padded_bits=pad, min_run_length=min_run_length)

    all_runs = [length for channel_runs in runs for length in channel_runs]
    counted = [length for length in all_runs if length >= min_run_length]

    assert report.min_run_length == min_run_length
    assert report.clipped_samples == sum(counted)
    assert report.clip_events == len(counted)
    assert report.longest_run == (max(all_runs) if all_runs else 0)


# ---------------------------------------------------------------------------
# Example and edge-case tests
# ---------------------------------------------------------------------------


def _float_audio(pcm: np.ndarray, fs: int) -> DecodedAudio:
    return DecodedAudio.from_pcm(pcm, fs, None)


def _faded(tone: np.ndarray, fs: int, fade_s: float = 0.01) -> np.ndarray:
    """Apply a Hann fade-in and fade-out; samples between the fades are untouched.

    A tone cut off at a non-zero value looks like a step to the oversampling
    filter, which adds Gibbs overshoot at the edges (see Property 10).
    """
    half = int(fade_s * fs)
    ramp = np.hanning(2 * half)
    window = np.ones(tone.shape[0])
    window[:half] = ramp[:half]
    window[-half:] = ramp[half:]
    return tone * window[:, np.newaxis]


@pytest.mark.parametrize("amp", [0.5, 0.1, 0.9])
def test_integrated_loudness_of_997hz_sine(amp: float) -> None:
    """A mono 997 Hz sine of amplitude A reads 20*log10(A) - 3.01 LUFS.

    **Validates: Requirements 6.1**
    """
    audio = _float_audio(sine(997.0, amp, 5.0, 48000), 48000)
    lufs = integrated_loudness(audio)
    assert lufs is not None
    assert lufs == pytest.approx(20.0 * np.log10(amp) - 3.01, abs=0.1)


def test_loudness_range_of_ebu_tech_3342_case_1() -> None:
    """EBU Tech 3342 case 1: stereo 1 kHz sine, 20 s at -20 dBFS then 20 s at -30 dBFS.

    **Validates: Requirements 6.3**
    """
    fs = 48000
    loud = sine(1000.0, 10.0 ** (-20.0 / 20.0), 20.0, fs)
    quiet = sine(1000.0, 10.0 ** (-30.0 / 20.0), 20.0, fs)
    mono = np.concatenate((loud, quiet), axis=0)
    audio = _float_audio(np.hstack((mono, mono)), fs)

    lra = loudness_range(audio)
    assert lra is not None
    assert lra == pytest.approx(10.0, abs=1.0)


def test_short_clip_has_no_loudness() -> None:
    """A 0.3 s clip is below the 0.4 s minimum, so integrated loudness and LRA are absent.

    **Validates: Requirements 6.2, 6.4**
    """
    audio = _float_audio(sine(997.0, 0.5, 0.3, 48000), 48000)
    assert integrated_loudness(audio) is None
    assert loudness_range(audio) is None


def test_six_channel_audio_has_no_loudness() -> None:
    """More than 5 channels yields no integrated loudness and no LRA.

    **Validates: Requirements 6.2, 6.4**
    """
    pcm = white_noise(4.0, 48000, rms_dbfs=-20.0, seed=1, channels=6)
    audio = _float_audio(pcm, 48000)
    assert integrated_loudness(audio) is None
    assert loudness_range(audio) is None


def test_silence_has_no_loudness_or_peaks() -> None:
    """All-zero audio is fully gated: loudness, LRA, and both peaks are absent.

    **Validates: Requirements 6.2, 6.4, 7.4**
    """
    audio = _float_audio(np.zeros((5 * 48000, 2)), 48000)
    assert integrated_loudness(audio) is None
    assert loudness_range(audio) is None
    assert true_peak(audio) == (None, None)


def test_2_5_second_clip_has_integrated_loudness_but_no_lra() -> None:
    """A 2.5 s clip is long enough for integrated loudness but shorter than the 3 s LRA window.

    **Validates: Requirements 6.2, 6.4**
    """
    audio = _float_audio(sine(997.0, 0.5, 2.5, 48000), 48000)
    assert integrated_loudness(audio) is not None
    assert loudness_range(audio) is None


@pytest.mark.parametrize("amp", [0.25, 0.5, 1.0])
def test_sample_peak_of_sine_with_known_amplitude(amp: float) -> None:
    """A 1 kHz sine at 48 kHz samples its crest exactly, so sample peak = 20*log10(A).

    **Validates: Requirements 7.1**
    """
    audio = _float_audio(sine(1000.0, amp, 1.0, 48000), 48000)
    tp, sp = true_peak(audio)
    assert sp == pytest.approx(20.0 * np.log10(amp), abs=1e-3)
    assert tp is not None
    assert sp is not None
    assert tp >= sp


@pytest.mark.parametrize("fs", [44100, 96000])
def test_true_peak_of_fs_over_4_sine_at_45_degrees(fs: int) -> None:
    """Sampled at fs/4 with 45 degree phase every sample is +/-A/sqrt(2), so the
    sample peak reads 3 dB low and the oversampled true peak recovers A.

    **Validates: Requirements 7.2**
    """
    amp = 0.9
    tone = sine(fs / 4.0, amp, 0.25, fs, phase=np.pi / 4.0)
    audio = _float_audio(_faded(tone, fs), fs)

    tp, sp = true_peak(audio)
    assert tp is not None
    assert sp is not None
    assert sp == pytest.approx(20.0 * np.log10(amp / np.sqrt(2.0)), abs=1e-3)
    assert tp == pytest.approx(20.0 * np.log10(amp), abs=0.5)


@pytest.mark.xfail(
    strict=True,
    reason=(
        "Requirement 7.2 uses 1x oversampling at >= 176.4 kHz, so at 192 kHz the true peak "
        "equals the sample peak (A/sqrt(2)) and sits 3 dB below A. The design table row "
        "'within 0.5 dB of A at 44.1, 96, and 192 kHz' contradicts Requirement 7.2."
    ),
)
def test_true_peak_of_fs_over_4_sine_at_45_degrees_192khz_within_half_db_of_amplitude() -> None:
    """Design test table: fs/4 sine at 45 degrees, true peak within 0.5 dB of A at 192 kHz.

    **Validates: Requirements 7.2**
    """
    fs, amp = 192000, 0.9
    tone = sine(fs / 4.0, amp, 0.25, fs, phase=np.pi / 4.0)
    audio = _float_audio(_faded(tone, fs), fs)

    tp, _ = true_peak(audio)
    assert tp is not None
    assert tp == pytest.approx(20.0 * np.log10(amp), abs=0.5)


def test_true_peak_at_192khz_equals_sample_peak() -> None:
    """At 176.4 kHz and above there is no oversampling, so true peak equals sample peak.

    **Validates: Requirements 7.2, 7.3**
    """
    fs, amp = 192000, 0.9
    tone = sine(fs / 4.0, amp, 0.25, fs, phase=np.pi / 4.0)
    audio = _float_audio(_faded(tone, fs), fs)

    tp, sp = true_peak(audio)
    assert tp is not None
    assert sp == pytest.approx(20.0 * np.log10(amp / np.sqrt(2.0)), abs=1e-3)
    assert tp == sp


def test_full_scale_sine_has_dr_zero() -> None:
    """A full-scale sine has peak equal to its RMS (x sqrt 2), so DR is 0 dB.

    16-bit quantization leaves per-channel DR within about 1e-5 dB of zero.

    **Validates: Requirements 8.1, 8.2**
    """
    fs = 48000
    native = quantize(sine(1000.0, 1.0, 9.0, fs), 16, dither="none")
    audio = DecodedAudio.from_pcm(native, fs, 16)

    score, channels = dr_score(audio)
    assert score == 0
    assert channels[0] is not None
    assert channels[0] == pytest.approx(0.0, abs=1e-3)


def test_stereo_with_one_silent_channel_uses_the_other_channel() -> None:
    """A silent channel has DR ``None`` and is left out of the average.

    **Validates: Requirements 8.2, 8.5**
    """
    fs = 8000
    noise = white_noise(9.0, fs, rms_dbfs=-20.0, seed=3)
    mono_score, mono_channels = dr_score(_float_audio(noise, fs))
    stereo = np.hstack((noise, np.zeros_like(noise)))
    score, channels = dr_score(_float_audio(stereo, fs))

    assert mono_channels[0] is not None
    assert channels[1] is None
    assert channels[0] == pytest.approx(mono_channels[0], abs=1e-9)
    assert score == mono_score


def test_dr_ignores_peak_in_trailing_partial_block() -> None:
    """Two full 3 s blocks plus a 0.5 s tail: a loud sample in the tail does not change DR.

    Block peaks are 0.5 and 0.3, so P = 0.3 and R = 0.5 (top 20% of two blocks is the
    loudest one), giving 20*log10(0.3/0.5). The 1.0 spike in the tail would raise P if
    the partial block were counted.

    **Validates: Requirements 8.3**
    """
    fs = 8000
    block = 3 * fs
    pcm = np.concatenate(
        (
            sine(1000.0, 0.5, 3.0, fs),
            sine(1000.0, 0.3, 3.0, fs),
            sine(1000.0, 0.2, 0.5, fs),
        ),
        axis=0,
    )
    pcm[2 * block + 100, 0] = 1.0

    score, channels = dr_score(_float_audio(pcm, fs))
    assert channels[0] is not None
    assert channels[0] == pytest.approx(20.0 * np.log10(0.3 / 0.5), abs=0.01)
    assert score == -4


def test_dr_of_one_second_signal_uses_a_single_block() -> None:
    """Audio shorter than 3 s is one block: P is its peak and R is its sqrt(2)-scaled RMS.

    **Validates: Requirements 8.4**
    """
    fs = 8000
    noise = white_noise(1.0, fs, rms_dbfs=-20.0, seed=5)
    audio = _float_audio(noise, fs)
    x = audio.float_samples[:, 0].astype(np.float64)
    expected = 20.0 * np.log10(np.max(np.abs(x)) / np.sqrt(2.0 * np.mean(x * x)))

    score, channels = dr_score(audio)
    assert channels[0] is not None
    assert channels[0] == pytest.approx(expected, abs=1e-6)
    assert score == int(round(expected))


def test_silence_has_no_dr_or_crest_factor() -> None:
    """All-zero audio gives no DR score, no per-channel DR, and no crest factor.

    **Validates: Requirements 8.5, 8.6**
    """
    audio = _float_audio(np.zeros((4 * 8000, 2)), 8000)
    assert dr_score(audio) == (None, (None, None))
    assert crest_factor(audio) is None


def test_crest_factor_of_sine_is_3_01_db() -> None:
    """A sine over whole cycles has crest factor 20*log10(sqrt 2) = 3.01 dB.

    **Validates: Requirements 8.6**
    """
    audio = _float_audio(sine(1000.0, 0.5, 1.0, 48000), 48000)
    cf = crest_factor(audio)
    assert cf is not None
    assert cf == pytest.approx(3.01, abs=0.01)


def test_analyze_loudness_reports_absent_fields_for_silence() -> None:
    """The combined report carries ``None`` for every unmeasurable field and no clipping.

    **Validates: Requirements 6.2, 7.4, 8.5, 8.6**
    """
    report = analyze_loudness(_float_audio(np.zeros((48000, 1)), 48000))
    assert report.integrated_lufs is None
    assert report.loudness_range_lu is None
    assert report.true_peak_dbtp is None
    assert report.sample_peak_dbfs is None
    assert report.dr_score is None
    assert report.crest_factor_db is None
    assert report.clipping.clipped_samples == 0
    assert report.clipping.longest_run == 0


@pytest.mark.parametrize("min_run_length", [0, -1])
def test_min_run_length_below_one_raises_value_error(min_run_length: int) -> None:
    """``min_run_length < 1`` is rejected by both ``count_clipping`` and ``analyze_loudness``.

    **Validates: Requirements 9.6**
    """
    audio = DecodedAudio.from_pcm(np.zeros((100, 1), dtype=np.int32), 44100, 16)
    with pytest.raises(ValueError, match="min_run_length"):
        count_clipping(audio, min_run_length=min_run_length)
    with pytest.raises(ValueError, match="min_run_length"):
        analyze_loudness(audio, min_run_length=min_run_length)
