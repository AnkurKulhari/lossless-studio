"""Tests for backend.dsp.engine."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from backend.dsp import engine
from backend.dsp.engine import analyze_audio, analyze_file
from backend.dsp.integrity import BitDepthStatus, Md5Status
from backend.dsp.models import Codec, Container, DecodedAudio
from backend.dsp.reader import open_audio
from backend.dsp.transcode import Verdict
from backend.tests.signals import quantize, white_noise, write_pcm, zero_pad

REPO_ROOT = Path(__file__).resolve().parents[2]


@st.composite
def _robustness_audio(draw: st.DrawFn) -> DecodedAudio:
    """Draw silence, sub-second clips, 6-channel, integer, or float audio beyond +/-1.0."""
    sample_rate = draw(st.sampled_from([8000, 22050, 44100, 48000, 96000]))
    channels = draw(st.sampled_from([1, 2, 6]))
    # Mix sub-second clips (including a single frame) with multi-second audio.
    duration_kind = draw(st.sampled_from(["tiny", "short", "medium"]))
    if duration_kind == "tiny":
        frames = draw(st.integers(min_value=1, max_value=64))
    elif duration_kind == "short":
        frames = draw(st.integers(min_value=1, max_value=sample_rate - 1))
    else:
        # Long enough for loudness range, DR, and transcode analysis to engage.
        frames = draw(st.integers(min_value=sample_rate, max_value=4 * sample_rate))
        frames = min(frames, 4 * 48000)
    kind = draw(st.sampled_from(["silence", "int", "int_sparse", "float", "float_hot"]))
    rng = np.random.default_rng(draw(st.integers(min_value=0, max_value=2**32 - 1)))

    bits: int | None
    if kind == "silence":
        bits = draw(st.sampled_from([None, 16, 24]))
        dtype = np.float64 if bits is None else np.int32
        samples = np.zeros((frames, channels), dtype=dtype)
    elif kind in ("int", "int_sparse"):
        bits = draw(st.sampled_from([8, 16, 24, 32]))
        lo, hi = -(1 << (bits - 1)), (1 << (bits - 1)) - 1
        samples = rng.integers(lo, hi, size=(frames, channels), endpoint=True, dtype=np.int64)
        if kind == "int_sparse":
            # Zero-padded low bits and exact full-scale runs exercise bit-depth and clipping paths.
            pad = draw(st.integers(min_value=0, max_value=bits - 1))
            samples = (samples >> pad) << pad
            samples[: max(1, frames // 4)] = hi >> pad << pad
        samples = samples.astype(np.int32)
    else:
        bits = None
        # float_hot reaches well beyond full scale; float stays within a few times it.
        peaks = [1e-6, 0.5, 1.0, 4.0] if kind == "float" else [10.0, 1e3, 1e6]
        peak = draw(st.sampled_from(peaks))
        samples = rng.uniform(-peak, peak, size=(frames, channels))

    return DecodedAudio.from_pcm(samples, sample_rate, bits)


@given(audio=_robustness_audio())
def test_analyses_never_raise_and_serialize_to_strict_json(audio: DecodedAudio) -> None:
    """Feature: dsp-analysis-engine, Property 22: Analyses never raise and serialize to strict JSON

    **Validates: Requirements 14.3, 14.6**
    """
    report = analyze_audio(audio, include_spectrogram=True)

    payload = report.to_dict()
    text = json.dumps(payload, allow_nan=False)

    # The round trip is lossless: strict JSON parses back to the same structure.
    assert json.loads(text) == payload
    assert payload["spectrogram"] is not None


_FS = 44100


def _write_fixture(path: Path, fmt: str, bits: int = 16, seconds: float = 4.0) -> np.ndarray:
    """Write a mono noise fixture and return its native-scale samples."""
    native = quantize(white_noise(seconds, _FS, rms_dbfs=-20.0, seed=7), bits)
    write_pcm(path, native, bits, _FS, fmt)
    return native


@pytest.mark.parametrize(
    ("fmt", "suffix", "container", "codec", "md5_status"),
    [
        ("WAV", ".wav", Container.WAV, Codec.PCM, Md5Status.NOT_APPLICABLE),
        ("FLAC", ".flac", Container.FLAC, Codec.FLAC, Md5Status.MATCH),
        ("CAF", ".caf", Container.CAF, Codec.ALAC, Md5Status.NOT_APPLICABLE),
    ],
)
def test_analyze_file_returns_populated_report_and_opens_once(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fmt: str,
    suffix: str,
    container: Container,
    codec: Codec,
    md5_status: Md5Status,
) -> None:
    """analyze_file populates every section and decodes the file exactly once.

    **Validates: Requirements 14.1, 14.2**
    """
    path = tmp_path / f"fixture{suffix}"
    native = _write_fixture(path, fmt)

    calls: list[Path] = []

    def spy(p: Path) -> DecodedAudio:
        calls.append(p)
        return open_audio(p)

    monkeypatch.setattr(engine, "open_audio", spy)

    report = analyze_file(path)

    assert calls == [path]
    assert report.metadata.container == container
    assert report.metadata.codec == codec
    assert report.metadata.sample_rate == _FS
    assert report.metadata.frames == native.shape[0]
    assert report.integrity.md5.status == md5_status
    assert report.integrity.bit_depth.status == BitDepthStatus.OK
    assert report.integrity.bit_depth.effective_bits == 16
    assert report.loudness.integrated_lufs is not None
    assert report.loudness.true_peak_dbtp is not None
    assert report.loudness.dr_score is not None
    assert report.transcode.verdict == Verdict.AUTHENTIC_LOSSLESS
    assert report.spectrogram is None
    json.dumps(report.to_dict(), allow_nan=False)


def test_zero_padded_full_scale_runs_in_24_bit_flac_count_as_clipping(tmp_path: Path) -> None:
    """16-bit full-scale runs padded into a 24-bit FLAC are judged against 16-bit full scale.

    **Validates: Requirements 14.1, 14.2**
    """
    native = quantize(white_noise(4.0, _FS, rms_dbfs=-20.0, seed=3), 16)
    hi, lo = 2**15 - 1, -(2**15)
    runs = [(1000, 5, hi), (20000, 4, lo), (90000, 7, hi)]
    for start, length, value in runs:
        native[start : start + length, 0] = value
    path = tmp_path / "padded.flac"
    write_pcm(path, zero_pad(native, 16, 24), 24, _FS, "FLAC")

    report = analyze_file(path)

    assert report.integrity.bit_depth.container_bits == 24
    assert report.integrity.bit_depth.effective_bits == 16
    assert report.integrity.bit_depth.padded_bits == 8
    clipping = report.loudness.clipping
    assert clipping.clip_events == len(runs)
    assert clipping.clipped_samples == sum(length for _, length, _ in runs)
    assert clipping.longest_run == 7


def test_include_spectrogram_toggle(tmp_path: Path) -> None:
    """The spectrogram is computed only on request.

    **Validates: Requirements 14.1**
    """
    path = tmp_path / "fixture.wav"
    _write_fixture(path, "WAV", seconds=2.0)

    default = analyze_file(path)
    explicit_off = analyze_file(path, include_spectrogram=False)
    with_spec = analyze_file(path, include_spectrogram=True)

    assert default.spectrogram is None
    assert default.to_dict()["spectrogram"] is None
    assert explicit_off.spectrogram is None
    assert with_spec.spectrogram is not None
    payload = with_spec.to_dict()
    assert payload["spectrogram"] is not None
    json.dumps(payload, allow_nan=False)


def test_importing_dsp_does_not_load_http_frameworks() -> None:
    """Importing backend.dsp leaves HTTP frameworks unloaded.

    **Validates: Requirements 14.4**
    """
    code = (
        "import sys, backend.dsp\n"
        "banned = ['fastapi', 'starlette', 'httpx', 'requests']\n"
        "loaded = [m for m in banned if m in sys.modules]\n"
        "assert not loaded, loaded\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        timeout=120,
    )

    assert result.returncode == 0, result.stderr


def test_hypothesis_profile_runs_at_least_100_examples() -> None:
    """The loaded Hypothesis profile runs at least 100 examples per property.

    **Validates: Requirements 14.5, 15.3**
    """
    assert settings().max_examples >= 100
