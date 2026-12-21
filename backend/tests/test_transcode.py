"""Tests for backend.dsp.transcode (segment spectra and cliff detection)."""

from __future__ import annotations

import numpy as np
import pytest

from backend.dsp.transcode import TranscodeConfig, find_cliff, segment_spectrum

CFG = TranscodeConfig()


def _noise(fs: int, fc: float | None, seed: int = 0, channels: int = 2) -> np.ndarray:
    """One Segment of white noise, optionally brick-wall low-passed at ``fc``, 16-bit quantized."""
    rng = np.random.default_rng(seed)
    x = rng.standard_normal((CFG.segment_samples, channels)) * 0.1
    if fc is not None:
        spec = np.fft.rfft(x, axis=0)
        spec[np.fft.rfftfreq(x.shape[0], 1 / fs) > fc] = 0.0
        x = np.fft.irfft(spec, n=x.shape[0], axis=0)
    return np.round(x * 32768) / 32768


def test_segment_spectrum_shape_and_smoothing():
    s = segment_spectrum(_noise(44_100, None), CFG)
    assert s.shape == (CFG.n_fft // 2 + 1,)
    assert np.all(np.isfinite(s))


def test_segment_spectrum_mono_1d_matches_2d():
    x = _noise(44_100, None, channels=1)
    np.testing.assert_allclose(segment_spectrum(x[:, 0], CFG), segment_spectrum(x, CFG))


def test_segment_spectrum_rejects_short_block():
    with pytest.raises(ValueError):
        segment_spectrum(np.zeros((CFG.n_fft - 1, 1)), CFG)


@pytest.mark.parametrize("fs", [44_100, 48_000])
def test_full_band_noise_has_no_cliff(fs):
    s = segment_spectrum(_noise(fs, None), CFG)
    assert find_cliff(s, fs / CFG.n_fft, CFG) == (None, None)


@pytest.mark.parametrize("fs,fc", [(44_100, 12_000), (44_100, 16_000), (44_100, 19_200), (48_000, 17_500)])
def test_brick_wall_cliff_is_located(fs, fc):
    s = segment_spectrum(_noise(fs, fc), CFG)
    cliff, drop = find_cliff(s, fs / CFG.n_fft, CFG)
    assert cliff is not None and drop is not None
    assert abs(cliff - fc) <= 300
    assert drop >= CFG.cliff_db


def test_cliff_above_search_range_is_ignored():
    fs = 44_100
    s = segment_spectrum(_noise(fs, fs / 2 - 400), CFG)
    assert find_cliff(s, fs / CFG.n_fft, CFG) == (None, None)


def test_low_sample_rate_has_empty_search_range():
    fs = 16_000
    s = segment_spectrum(_noise(fs, 4_000), CFG)
    assert find_cliff(s, fs / CFG.n_fft, CFG) == (None, None)


# --- detect_transcode: cutoff aggregation, verdict, confidence ---------------

from hypothesis import given, settings  # noqa: E402
from hypothesis import strategies as st  # noqa: E402

from backend.dsp.models import DecodedAudio  # noqa: E402
from backend.dsp.transcode import Verdict, detect_transcode  # noqa: E402

FS = 44_100
_POOL: dict[tuple[int, float | None], np.ndarray] = {}


def _segment(i: int, fc: float | None) -> np.ndarray:
    key = (i, fc)
    if key not in _POOL:
        _POOL[key] = _noise(FS, fc, seed=i)
    return _POOL[key]


def _audio(cutoffs: list[float | None]) -> DecodedAudio:
    """Audio of back-to-back Segments, each low-passed at the matching cutoff (None = full band)."""
    x = np.concatenate([_segment(i, fc) for i, fc in enumerate(cutoffs)])
    return DecodedAudio.from_pcm(x, FS, None)


@pytest.mark.parametrize("fs", [8000, 16000, 22050])
def test_empty_search_band_is_inconclusive(fs):
    audio = DecodedAudio.from_pcm(np.tile(_noise(fs, None), (5, 1)), fs, None)
    result = detect_transcode(audio)
    assert result.verdict is Verdict.INCONCLUSIVE
    assert result.confidence == 0


def test_full_band_is_authentic_lossless():
    r = detect_transcode(_audio([None] * 8))
    assert r.verdict is Verdict.AUTHENTIC_LOSSLESS
    assert r.cutoff_hz is None
    assert r.agreement == 0.0
    assert r.confidence == 1.0
    assert r.nyquist_hz == FS / 2
    assert len(r.segments) == 8
    assert all(s.cliff_hz is None and s.drop_db is None for s in r.segments)


def test_consistent_low_cutoff_is_lossy_source():
    r = detect_transcode(_audio([16_000] * 8))
    assert r.verdict is Verdict.LOSSY_SOURCE
    assert r.cutoff_hz is not None and abs(r.cutoff_hz - 16_000) <= 300
    assert r.agreement == 1.0
    assert 0.0 < r.confidence <= 1.0
    assert all(s.cliff_hz is not None and s.drop_db is not None for s in r.segments)
    d = r.to_dict()
    assert d["verdict"] == "LOSSY_SOURCE" and len(d["segments"]) == 8


def test_cutoff_above_lossy_max_is_suspected_transcode():
    r = detect_transcode(_audio([20_000] * 8))
    assert r.verdict is Verdict.SUSPECTED_TRANSCODE
    assert r.cutoff_hz is not None and 19_500 < r.cutoff_hz < 20_900
    assert r.agreement == 1.0


def test_cliff_at_or_above_antialias_limit_is_not_evidence():
    r = detect_transcode(_audio([21_200] * 8))
    assert r.verdict is Verdict.AUTHENTIC_LOSSLESS
    assert r.cutoff_hz is None
    assert r.agreement == 0.0


def test_too_few_segments_is_inconclusive():
    r = detect_transcode(_audio([16_000] * 4))
    assert r.verdict is Verdict.INCONCLUSIVE
    assert r.cutoff_hz is None and r.confidence == 0.0


def test_half_agreement_is_authentic_with_complementary_confidence():
    r = detect_transcode(_audio([16_000] * 4 + [None] * 4))
    assert r.verdict is Verdict.AUTHENTIC_LOSSLESS
    assert r.cutoff_hz is None
    assert r.agreement == 0.5
    assert r.confidence == pytest.approx(0.5)


def test_disagreeing_cutoffs_do_not_count_as_agreeing():
    # 5 segments at 16 kHz, 3 at 18 kHz (outside the 300 Hz tolerance of the median).
    r = detect_transcode(_audio([16_000] * 5 + [18_000] * 3))
    assert r.agreement == pytest.approx(5 / 8)
    assert r.verdict is Verdict.SUSPECTED_TRANSCODE


@settings(max_examples=25)
@given(st.lists(st.sampled_from([None, 16_000]), min_size=8, max_size=8))
def test_verdict_follows_agreement_thresholds(pattern):
    """**Validates: Requirements 11.3, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6**"""
    r = detect_transcode(_audio(pattern))
    k = sum(c is not None for c in pattern)
    assert r.agreement == pytest.approx(k / 8)
    assert 0.0 <= r.agreement <= 1.0 and 0.0 <= r.confidence <= 1.0
    assert r.nyquist_hz == FS / 2 and len(r.segments) == 8
    if k / 8 < 0.6:
        assert r.verdict is Verdict.AUTHENTIC_LOSSLESS
        assert r.cutoff_hz is None
        assert r.confidence == pytest.approx(1 - k / 8)
    else:
        assert r.cutoff_hz is not None and abs(r.cutoff_hz - 16_000) <= 300
        expected = Verdict.LOSSY_SOURCE if k / 8 >= 0.8 else Verdict.SUSPECTED_TRANSCODE
        assert r.verdict is expected


# --- Property 13: full-band content is authentic -----------------------------
from backend.tests.signals import quantize, white_noise  # noqa: E402


@given(
    fs=st.sampled_from([44_100, 48_000]),
    seconds=st.floats(min_value=6.0, max_value=10.0),
    rms_dbfs=st.floats(min_value=-30.0, max_value=-10.0),
    bits=st.sampled_from([16, 24]),
    seed=st.integers(min_value=0, max_value=2**32 - 1),
)
def test_full_band_noise_is_authentic_property(fs, seconds, rms_dbfs, bits, seed):
    """Feature: dsp-analysis-engine, Property 13: Full-band content is authentic

    **Validates: Requirements 11.1, 11.2, 12.1**
    """
    x = white_noise(seconds, fs, rms_dbfs=rms_dbfs, seed=seed)
    audio = DecodedAudio.from_pcm(quantize(x, bits, seed=seed), fs, bits)
    r = detect_transcode(audio)
    assert r.verdict is Verdict.AUTHENTIC_LOSSLESS
    assert r.cutoff_hz is None


# --- Property 14: strong band limit is a lossy source ------------------------
from backend.tests.signals import brickwall_lowpass  # noqa: E402


@given(
    fs=st.sampled_from([44_100, 48_000]),
    seconds=st.floats(min_value=6.0, max_value=10.0),
    rms_dbfs=st.floats(min_value=-30.0, max_value=-10.0),
    fc=st.floats(min_value=12_000.0, max_value=19_200.0),
    seed=st.integers(min_value=0, max_value=2**32 - 1),
)
def test_strong_band_limit_is_lossy_source_property(fs, seconds, rms_dbfs, fc, seed):
    """Feature: dsp-analysis-engine, Property 14: Strong band limit is a lossy source

    **Validates: Requirements 11.2, 11.3, 12.2**
    """
    x = brickwall_lowpass(white_noise(seconds, fs, rms_dbfs=rms_dbfs, seed=seed), fs, fc)
    audio = DecodedAudio.from_pcm(quantize(x, 16, seed=seed), fs, 16)
    r = detect_transcode(audio)
    assert r.verdict is Verdict.LOSSY_SOURCE
    assert r.cutoff_hz is not None
    assert abs(r.cutoff_hz - fc) <= 300


# --- Property 15: weak band limit is a suspected transcode -------------------
@given(
    seconds=st.floats(min_value=6.0, max_value=10.0),
    rms_dbfs=st.floats(min_value=-30.0, max_value=-10.0),
    fc=st.floats(min_value=19_800.0, max_value=20_600.0),
    seed=st.integers(min_value=0, max_value=2**32 - 1),
)
def test_weak_band_limit_is_suspected_transcode_property(seconds, rms_dbfs, fc, seed):
    """Feature: dsp-analysis-engine, Property 15: Weak band limit is a suspected transcode

    **Validates: Requirements 11.3, 12.3**
    """
    x = brickwall_lowpass(white_noise(seconds, 44_100, rms_dbfs=rms_dbfs, seed=seed), 44_100, fc)
    audio = DecodedAudio.from_pcm(quantize(x, 16, seed=seed), 44_100, 16)
    r = detect_transcode(audio)
    assert r.verdict is Verdict.SUSPECTED_TRANSCODE
    assert r.cutoff_hz is not None
    assert abs(r.cutoff_hz - fc) <= 300


# --- Property 16: quiet intro does not change the verdict --------------------
@given(
    band_limited=st.booleans(),
    fs=st.sampled_from([44_100, 48_000]),
    seconds=st.floats(min_value=6.0, max_value=10.0),
    rms_dbfs=st.floats(min_value=-30.0, max_value=-10.0),
    intro_seconds=st.floats(min_value=2.0, max_value=10.0),
    intro_rms_dbfs=st.floats(min_value=-90.0, max_value=-62.0),
    fc=st.floats(min_value=12_000.0, max_value=19_200.0),
    bits=st.sampled_from([16, 24]),
    seed=st.integers(min_value=0, max_value=2**32 - 2),
)
def test_quiet_intro_does_not_change_verdict_property(
    band_limited, fs, seconds, rms_dbfs, intro_seconds, intro_rms_dbfs, fc, bits, seed
):
    """Feature: dsp-analysis-engine, Property 16: Quiet intro does not change the verdict

    **Validates: Requirements 10.2**
    """

    def content(secs: float, level_dbfs: float, s: int) -> np.ndarray:
        x = white_noise(secs, fs, rms_dbfs=level_dbfs, seed=s)
        return brickwall_lowpass(x, fs, fc) if band_limited else x

    # Property 14 signals are 16-bit band-limited noise; Property 13 signals are full-band.
    q_bits = 16 if band_limited else bits
    main = content(seconds, rms_dbfs, seed)
    intro = content(intro_seconds, intro_rms_dbfs, seed + 1)

    plain = detect_transcode(DecodedAudio.from_pcm(quantize(main, q_bits, seed=seed), fs, q_bits))
    with_intro = detect_transcode(
        DecodedAudio.from_pcm(quantize(np.concatenate([intro, main]), q_bits, seed=seed), fs, q_bits)
    )

    expected = Verdict.LOSSY_SOURCE if band_limited else Verdict.AUTHENTIC_LOSSLESS
    assert plain.verdict is expected
    assert with_intro.verdict is plain.verdict
    if band_limited:
        assert with_intro.cutoff_hz is not None
        assert abs(with_intro.cutoff_hz - fc) <= 300
    else:
        assert with_intro.cutoff_hz is None


# --- Property 17: transcode report invariants --------------------------------
from backend.tests.signals import sine  # noqa: E402

_PART_KINDS = ("noise", "lowpassed", "tone", "silence")


@st.composite
def _part_spec(draw):
    return (
        draw(st.sampled_from(_PART_KINDS)),
        draw(st.floats(min_value=0.3, max_value=2.5)),  # seconds
        draw(st.floats(min_value=-75.0, max_value=-12.0)),  # level, dBFS
        draw(st.floats(min_value=12_000.0, max_value=20_800.0)),  # low-pass cutoff / tone Hz
    )


def _build_part(kind, seconds, level_dbfs, freq, fs, channels, seed):
    n = int(round(seconds * fs))
    if kind == "silence":
        return np.zeros((n, channels))
    if kind == "tone":
        return np.repeat(sine(freq, 10.0 ** (level_dbfs / 20.0), seconds, fs), channels, axis=1)
    x = white_noise(seconds, fs, rms_dbfs=level_dbfs, seed=seed, channels=channels)
    return brickwall_lowpass(x, fs, freq) if kind == "lowpassed" else x


def _is_scattered(r) -> bool:
    """True when ``r`` came from the scattered-cliff rule instead of the clustered one."""
    evidence = [s.cliff_hz for s in r.segments if s.cliff_hz is not None and s.cliff_hz < CFG.antialias_max_hz]
    if r.verdict is not Verdict.LOSSY_SOURCE or not evidence:
        return False
    median = float(np.median(evidence))
    clustered = sum(abs(c - median) <= CFG.cutoff_tolerance_hz for c in evidence) / len(r.segments)
    return clustered < CFG.suspect_agreement


@given(
    parts=st.lists(_part_spec(), min_size=1, max_size=5),
    fs=st.sampled_from([44_100, 48_000]),
    channels=st.sampled_from([1, 2]),
    seed=st.integers(min_value=0, max_value=2**32 - 2),
)
@settings(max_examples=100, deadline=None)
def test_transcode_report_invariants_property(parts, fs, channels, seed):
    """Feature: dsp-analysis-engine, Property 17: Transcode report invariants

    **Validates: Requirements 10.1, 10.2, 10.3, 12.1, 12.4, 12.5, 12.6**
    """
    x = np.concatenate(
        [_build_part(*p, fs=fs, channels=channels, seed=seed + i) for i, p in enumerate(parts)]
    )
    audio = DecodedAudio.from_pcm(quantize(x, 16, seed=seed), fs, 16)
    r = detect_transcode(audio)

    seg_len = CFG.segment_samples
    n_frames = audio.samples.shape[0]

    # Ranges and Nyquist.
    assert 0.0 <= r.confidence <= 1.0
    assert 0.0 <= r.agreement <= 1.0
    assert r.nyquist_hz == fs / 2

    # Segment selection: bounded count, distinct segment-aligned offsets inside the
    # audio, and RMS at or above the -50 dBFS floor.
    assert len(r.segments) <= CFG.max_segments
    indices = [round(s.start_s * fs / seg_len) for s in r.segments]
    for s, i in zip(r.segments, indices):
        assert s.start_s * fs == pytest.approx(i * seg_len, abs=1e-6)
        assert 0 <= i and (i + 1) * seg_len <= n_frames
        assert s.rms_dbfs >= CFG.min_segment_rms_dbfs
    assert len(set(indices)) == len(indices)

    # INCONCLUSIVE exactly when fewer than min_segments segments were reported.
    assert (r.verdict is Verdict.INCONCLUSIVE) == (len(r.segments) < CFG.min_segments)

    # cutoff_hz is None exactly for AUTHENTIC_LOSSLESS and INCONCLUSIVE.
    no_cutoff = r.verdict in (Verdict.AUTHENTIC_LOSSLESS, Verdict.INCONCLUSIVE)
    assert (r.cutoff_hz is None) == no_cutoff

    if r.verdict is Verdict.INCONCLUSIVE:
        assert r.confidence == 0.0
    elif r.verdict is Verdict.AUTHENTIC_LOSSLESS:
        assert r.confidence == pytest.approx(1.0 - r.agreement)
    elif _is_scattered(r):
        # Cliffs that do not cluster: LOSSY_SOURCE from the scattered-cliff rule.
        assert r.verdict is Verdict.LOSSY_SOURCE
        cliffs = [s.cliff_hz for s in r.segments if s.cliff_hz is not None]
        drops = [s.drop_db for s in r.segments if s.drop_db is not None]
        assert r.agreement == pytest.approx(len(cliffs) / len(r.segments))
        assert r.agreement >= CFG.scattered_agreement
        assert max(cliffs) <= CFG.lossy_max_hz
        assert r.cutoff_hz == pytest.approx(np.percentile(cliffs, CFG.scattered_percentile))
        expected = min(1.0, max(0.0, r.agreement * float(np.median(drops)) / CFG.full_confidence_drop_db))
        assert r.confidence == pytest.approx(expected)
    else:
        # Recompute agreement and confidence from the reported segments.
        limit = min(CFG.antialias_max_hz, CFG.antialias_nyquist_ratio * r.nyquist_hz)
        agreeing = [
            s
            for s in r.segments
            if s.cliff_hz is not None
            and s.drop_db is not None
            and s.cliff_hz < limit
            and abs(s.cliff_hz - r.cutoff_hz) <= CFG.cutoff_tolerance_hz
        ]
        assert agreeing
        agreement = len(agreeing) / len(r.segments)
        assert r.agreement == pytest.approx(agreement)
        # Requirement 12.4: clamp(Agreement * median agreeing drop / 50 dB, 0, 1).
        median_drop = float(np.median([s.drop_db for s in agreeing]))
        expected = min(1.0, max(0.0, agreement * median_drop / CFG.full_confidence_drop_db))
        assert r.confidence == pytest.approx(expected)
        assert r.agreement >= CFG.suspect_agreement
        lossy = r.agreement >= CFG.lossy_agreement and r.cutoff_hz <= CFG.lossy_max_hz
        assert r.verdict is (Verdict.LOSSY_SOURCE if lossy else Verdict.SUSPECTED_TRANSCODE)


# --- Task 6.9: example and edge-case tests -----------------------------------
# Requirements: 10.3, 12.1, 12.2


@pytest.mark.parametrize("channels", [1, 2])
def test_silence_is_inconclusive_with_zero_confidence(channels):
    """**Validates: Requirements 10.3**"""
    audio = DecodedAudio.from_pcm(np.zeros((10 * FS, channels), dtype=np.int32), FS, 16)
    r = detect_transcode(audio)
    assert r.verdict is Verdict.INCONCLUSIVE
    assert r.confidence == 0.0
    assert r.cutoff_hz is None
    assert r.segments == ()
    assert r.nyquist_hz == FS / 2


def test_one_second_clip_is_inconclusive_with_zero_confidence():
    """**Validates: Requirements 10.3**"""
    x = white_noise(1.0, FS, rms_dbfs=-20.0, seed=1, channels=2)
    r = detect_transcode(DecodedAudio.from_pcm(quantize(x, 16, seed=1), FS, 16))
    assert r.verdict is Verdict.INCONCLUSIVE
    assert r.confidence == 0.0
    assert r.cutoff_hz is None
    assert len(r.segments) < CFG.min_segments


def test_tone_at_20khz_over_full_band_noise_is_not_lossy_source():
    """**Validates: Requirements 12.1, 12.2**"""
    x = white_noise(8.0, FS, rms_dbfs=-25.0, seed=2) + sine(20_000.0, 0.1, 8.0, FS)
    r = detect_transcode(DecodedAudio.from_pcm(quantize(x, 16, seed=2), FS, 16))
    assert r.verdict is not Verdict.LOSSY_SOURCE
    assert r.verdict is Verdict.AUTHENTIC_LOSSLESS
    assert r.cutoff_hz is None


def test_16khz_lowpassed_noise_simulating_128kbps_mp3_is_lossy_source():
    """**Validates: Requirements 12.2**"""
    x = brickwall_lowpass(white_noise(8.0, FS, rms_dbfs=-20.0, seed=3, channels=2), FS, 16_000.0)
    r = detect_transcode(DecodedAudio.from_pcm(quantize(x, 16, seed=3), FS, 16))
    assert r.verdict is Verdict.LOSSY_SOURCE
    assert r.cutoff_hz is not None
    assert abs(r.cutoff_hz - 16_000.0) <= 300.0
    assert r.agreement >= CFG.lossy_agreement
    assert 0.0 < r.confidence <= 1.0


# --- Upsampled CD-to-Hi-Res files (sample rate above 48 kHz) -----------------
from scipy.signal import resample  # noqa: E402

from backend.dsp.transcode import upsample_explanation  # noqa: E402
from backend.tests.signals import piano_like  # noqa: E402

UPSAMPLE_44 = "Upsampled from 44.1/48 kHz: no ultrasonic energy above 22.05 kHz"


def _upsampled(src_fs: int, dst_fs: int, rms_dbfs: float, seed: int = 3, seconds: float = 8.0) -> DecodedAudio:
    """A dithered 16-bit piano phrase at ``src_fs``, FFT-resampled to ``dst_fs`` and stored as 24-bit.

    The FFT resampler is a perfect band limiter, like the high-quality resamplers
    used to convert CD masters into Hi-Res containers.
    """
    x = piano_like(seconds, src_fs, rms_dbfs=rms_dbfs, seed=seed)
    src = quantize(x, 16, seed=seed) / 32768.0
    up = resample(src, round(src.shape[0] * dst_fs / src_fs), axis=0)
    return DecodedAudio.from_pcm(quantize(up, 24, seed=seed), dst_fs, 24)


@pytest.mark.parametrize("rms_dbfs", [-30.0, -45.0], ids=["piano", "quiet"])
@pytest.mark.parametrize("dst_fs", [88_200, 96_000, 192_000])
def test_cd_audio_in_hi_res_container_is_suspected_transcode(dst_fs, rms_dbfs):
    r = detect_transcode(_upsampled(44_100, dst_fs, rms_dbfs))
    assert r.verdict is Verdict.SUSPECTED_TRANSCODE
    assert r.cutoff_hz == 22_050.0
    assert r.explanation == UPSAMPLE_44
    assert r.nyquist_hz == dst_fs / 2
    assert r.agreement >= CFG.lossy_agreement
    assert 0.5 < r.confidence <= 1.0


def test_48khz_source_in_96khz_container_reports_24khz_cutoff():
    r = detect_transcode(_upsampled(48_000, 96_000, -30.0))
    assert r.verdict is Verdict.SUSPECTED_TRANSCODE
    assert r.cutoff_hz == 24_000.0
    assert r.explanation == "Upsampled from 44.1/48 kHz: no ultrasonic energy above 24 kHz"


def test_upsample_report_is_json_safe_and_carries_explanation():
    d = detect_transcode(_upsampled(44_100, 96_000, -30.0)).to_dict()
    assert d["verdict"] == "SUSPECTED_TRANSCODE"
    assert d["cutoff_hz"] == 22_050.0
    assert d["explanation"] == UPSAMPLE_44
    assert any(s["cliff_hz"] == 22_050.0 and s["drop_db"] > 25.0 for s in d["segments"])


def test_upsample_band_levels_are_ordered_as_documented():
    audio = _upsampled(44_100, 96_000, -30.0)
    x = audio.float_samples[: CFG.segment_samples * 4]
    from backend.dsp.transcode import _segment_power, upsample_stats

    st = next(s for s in upsample_stats(_segment_power(x, CFG), 96_000, CFG) if s.edge_hz == 22_050.0)
    assert st.ultra_p95_db < CFG.empty_abs_dbfs
    assert st.audible_db - st.ultra_p95_db > CFG.empty_rel_db
    assert st.ultra_mean_db <= st.ultra_p95_db + 3.0
    assert st.shelf_db > st.ultra_p95_db + CFG.upsample_drop_db
    assert st.drop_db >= CFG.upsample_drop_db


def test_native_hi_res_with_ultrasonic_noise_is_authentic():
    fs = 96_000
    x = piano_like(8.0, fs, rms_dbfs=-30.0, seed=3)
    x = x + white_noise(8.0, fs, rms_dbfs=-85.0, seed=4, channels=2)  # air up to 48 kHz
    r = detect_transcode(DecodedAudio.from_pcm(quantize(x, 24, seed=3), fs, 24))
    assert r.verdict is Verdict.AUTHENTIC_LOSSLESS
    assert r.cutoff_hz is None and r.explanation is None


def test_native_hi_res_with_flat_noise_floor_is_authentic():
    """A floor with no step at 22.05 kHz is not an upsample, even though it is nearly empty."""
    fs = 96_000
    x = piano_like(8.0, fs, rms_dbfs=-30.0, seed=3)
    x = x + white_noise(8.0, fs, rms_dbfs=-100.0, seed=4, channels=2)
    r = detect_transcode(DecodedAudio.from_pcm(quantize(x, 24, seed=3), fs, 24))
    assert r.verdict is Verdict.AUTHENTIC_LOSSLESS


def test_strong_ultrasonic_tone_blocks_upsample_verdict():
    """A narrowband 30 kHz tone sits in under 5 % of the ultrasonic bins, so only the band mean sees it."""
    fs = 96_000
    audio = _upsampled(44_100, fs, -30.0)
    tone = sine(30_000.0, 10 ** (-60.0 / 20.0), audio.float_samples.shape[0] / fs, fs)
    x = audio.float_samples + tone
    r = detect_transcode(DecodedAudio.from_pcm(quantize(x, 24, seed=3), fs, 24))
    assert r.verdict is Verdict.AUTHENTIC_LOSSLESS


def test_audible_lowpass_in_hi_res_container_keeps_cliff_verdict():
    fs = 96_000
    x = brickwall_lowpass(white_noise(8.0, fs, rms_dbfs=-20.0, seed=3, channels=2), fs, 16_000.0)
    r = detect_transcode(DecodedAudio.from_pcm(quantize(x, 24, seed=3), fs, 24))
    assert r.verdict is Verdict.LOSSY_SOURCE
    assert r.cutoff_hz is not None and abs(r.cutoff_hz - 16_000.0) <= 1_000.0
    assert r.explanation is None


def test_upsample_check_is_skipped_at_or_below_48khz():
    """A 44.1 kHz file has no ultrasonic band to test."""
    x = piano_like(8.0, FS, rms_dbfs=-30.0, seed=3)
    r = detect_transcode(DecodedAudio.from_pcm(quantize(x, 16, seed=3), FS, 16))
    assert r.verdict is Verdict.AUTHENTIC_LOSSLESS
    assert r.explanation is None


def test_too_short_upsample_is_inconclusive():
    r = detect_transcode(_upsampled(44_100, 96_000, -30.0, seconds=1.0))
    assert r.verdict is Verdict.INCONCLUSIVE


@pytest.mark.parametrize(
    "verdict,cutoff,nyquist,expected",
    [
        (Verdict.SUSPECTED_TRANSCODE, 22_050.0, 48_000.0, UPSAMPLE_44),
        (Verdict.SUSPECTED_TRANSCODE, 24_000.0, 48_000.0, "Upsampled from 44.1/48 kHz: no ultrasonic energy above 24 kHz"),
        ("SUSPECTED_TRANSCODE", 22_050.0, 48_000.0, UPSAMPLE_44),  # as stored in the database
        (Verdict.SUSPECTED_TRANSCODE, 20_000.0, 22_050.0, None),
        (Verdict.SUSPECTED_TRANSCODE, 22_050.0, 24_000.0, None),
        (Verdict.LOSSY_SOURCE, 22_050.0, 48_000.0, None),
        (Verdict.SUSPECTED_TRANSCODE, None, 48_000.0, None),
    ],
)
def test_upsample_explanation(verdict, cutoff, nyquist, expected):
    assert upsample_explanation(verdict, cutoff, nyquist) == expected


# --- Lossy decodes whose band limit moves between Segments --------------------
# A 128 kbps MP3 decoded into a 24-bit FLAC: the encoder low-pass sits near 16 kHz
# but drifts between 13 and 16.5 kHz from passage to passage, and sparse low-level
# spikes remain above it.

SCATTERED = [16_500, 13_100, 13_400, 13_400, 13_400, 14_900, 13_800, 13_500]


def test_scattered_mp3_cutoffs_are_lossy_source():
    r = detect_transcode(_audio(SCATTERED))
    assert r.verdict is Verdict.LOSSY_SOURCE
    assert r.agreement == 1.0
    # The track cutoff is the encoder's limit, not the median dip.
    assert r.cutoff_hz is not None and 14_500 <= r.cutoff_hz <= 16_800
    assert 0.5 < r.confidence <= 1.0


def test_scattered_cutoffs_in_too_few_segments_stay_authentic():
    r = detect_transcode(_audio(SCATTERED[:6] + [None, None]))  # 6 of 8 = 0.75 < 0.8
    assert r.verdict is Verdict.AUTHENTIC_LOSSLESS
    assert r.cutoff_hz is None


def test_scattered_cutoffs_with_a_high_cliff_are_not_lossy_source():
    """A cliff above 19.5 kHz is not clearly an encoder's, so the scattered rule does not apply."""
    r = detect_transcode(_audio(SCATTERED[:7] + [20_000]))
    assert r.verdict is not Verdict.LOSSY_SOURCE


def _spiky_spectrum(tail_spike_db: float, spike_share: float, floor_db: float = -100.0) -> np.ndarray:
    """dB spectrum at 44.1 kHz: -60 dB up to 16 kHz, then a floor with a share of bins lifted by ``tail_spike_db``."""
    n = CFG.n_fft // 2 + 1
    bin_hz = 44_100 / CFG.n_fft
    s = np.full(n, -60.0)
    k = int(16_000 / bin_hz)
    s[k:] = floor_db
    rng = np.random.default_rng(0)
    spikes = rng.random(n - k) < spike_share
    s[k:][spikes] += tail_spike_db
    return s


def test_cliff_tolerates_sparse_spikes_above_the_band_limit():
    """Decoded MP3s leave low-level spikes in the empty band; a 40 dB cliff still counts."""
    s = _spiky_spectrum(tail_spike_db=15.0, spike_share=0.2)
    cliff, drop = find_cliff(s, 44_100 / CFG.n_fft, CFG)
    assert cliff is not None and abs(cliff - 16_000) <= 300
    assert drop >= 35.0


def test_cliff_rejects_a_tail_that_recovers_most_of_the_drop():
    s = _spiky_spectrum(tail_spike_db=32.0, spike_share=0.2)
    assert find_cliff(s, 44_100 / CFG.n_fft, CFG) == (None, None)


def _rolloff_48k_in_96k(seed: int = 3) -> DecodedAudio:
    """A 48 kHz master with energy right up to a gradual anti-alias roll-off, stored at 96 kHz / 24-bit.

    The high band is noise shaped like a measured 48 kHz master: about -75 dBFS per bin at
    20 kHz, falling through -96 dB at 22.5 kHz and -122 dB at 23.5 kHz to nothing at 24 kHz.
    The part above 22.5 kHz sits more than 45 dB under the audible band, so it reads as
    "empty" there even though it is the source's own roll-off.
    """
    fs = 48_000
    x = piano_like(8.0, fs, rms_dbfs=-20.0, seed=seed)  # loud, like a modern master
    air = white_noise(8.0, fs, rms_dbfs=-37.0, seed=seed + 1, channels=2)
    f = np.fft.rfftfreq(air.shape[0], 1 / fs)
    knots_hz = [0, 18_000, 20_000, 22_000, 22_500, 23_000, 23_500, 23_900, 24_000]
    knots_db = [-200, -200, 0, -15, -36, -50, -62, -100, -200]
    gain = 10.0 ** (np.interp(f, knots_hz, knots_db) / 20.0)
    air = np.fft.irfft(np.fft.rfft(air, axis=0) * gain[:, None], n=air.shape[0], axis=0)
    src = quantize(x + air, 24, seed=seed) / 2**23
    up = resample(src, src.shape[0] * 2, axis=0)
    return DecodedAudio.from_pcm(quantize(up, 24, seed=seed), 96_000, 24)


def test_48khz_source_with_gradual_rolloff_is_reported_at_24khz():
    """The roll-off band reads as empty against the audible band, so some segments also pass the
    22.05 kHz test. Edges are tried highest first so every segment votes for 24 kHz."""
    r = detect_transcode(_rolloff_48k_in_96k())
    assert r.verdict is Verdict.SUSPECTED_TRANSCODE
    assert r.cutoff_hz == 24_000.0
    assert r.agreement == 1.0
    assert r.explanation == "Upsampled from 44.1/48 kHz: no ultrasonic energy above 24 kHz"


def test_edge_order_matters_for_gradual_rolloff():
    """Guards the ordering: trying 22.05 kHz first splits the votes and misses the file."""
    wrong_order = TranscodeConfig(upsample_edges_hz=(22_050.0, 24_000.0))
    assert detect_transcode(_rolloff_48k_in_96k(), wrong_order).verdict is Verdict.AUTHENTIC_LOSSLESS
    assert TranscodeConfig().upsample_edges_hz == (24_000.0, 22_050.0)
