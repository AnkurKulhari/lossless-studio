"""Tests for ``backend.dsp.integrity``."""

from __future__ import annotations

import hashlib
import json
import math
import re
import tempfile
from pathlib import Path

import numpy as np
from hypothesis import assume, given
from hypothesis import strategies as st

from backend.dsp.integrity import (
    BitDepthStatus,
    Md5Status,
    analyze_bit_depth,
    check_integrity,
    compute_pcm_md5,
    verify_flac_md5,
)
from backend.dsp.models import DecodedAudio
from backend.dsp.reader import open_audio
from backend.tests.signals import patch_flac_md5, quantize, sine, write_pcm, zero_pad
from backend.tests.strategies import native_int_arrays, sample_rates


def reference_md5(samples: np.ndarray, bits: int) -> bytes:
    """Pure-Python FLAC reference: interleaved, signed, little-endian, ceil(b/8) bytes."""
    width = math.ceil(bits / 8)
    h = hashlib.md5()
    for frame in samples.tolist():
        for value in frame:
            h.update(int(value).to_bytes(width, "little", signed=True))
    return h.digest()


@given(
    st.sampled_from([8, 16, 24]).flatmap(
        lambda b: st.tuples(
            st.just(b),
            native_int_arrays(b, channels=st.sampled_from([1, 2, 3, 6]), max_frames=300),
            st.one_of(st.none(), st.integers(min_value=1, max_value=400)),
        )
    )
)
def test_md5_packing_matches_flac_reference(case: tuple[int, np.ndarray, int | None]) -> None:
    """Feature: dsp-analysis-engine, Property 4: MD5 packing matches the FLAC reference layout

    For any native integer array and bit depth b in {8, 16, 24},
    ``compute_pcm_md5`` equals the MD5 of a pure-Python reference that packs each
    interleaved sample with ``int.to_bytes(ceil(b/8), "little", signed=True)``,
    regardless of the internal chunk size.

    **Validates: Requirements 4.1**
    """
    bits, samples, chunk_frames = case
    expected = reference_md5(samples, bits)

    if chunk_frames is None:
        actual = compute_pcm_md5(samples, bits)
    else:
        actual = compute_pcm_md5(samples, bits, chunk_frames=chunk_frames)

    assert actual == expected


@given(
    st.sampled_from([8, 16, 24]).flatmap(
        lambda b: st.tuples(
            st.just(b),
            native_int_arrays(b, channels=st.sampled_from([1, 2]), max_frames=300),
        )
    ),
    sample_rates,
    st.binary(min_size=16, max_size=16),
)
def test_md5_verification_status(
    case: tuple[int, np.ndarray], fs: int, other_digest: bytes
) -> None:
    """Feature: dsp-analysis-engine, Property 5: MD5 verification status
    For any FLAC file, patching the independently computed reference digest into
    STREAMINFO yields ``MATCH``, and patching any different non-zero digest
    yields ``MISMATCH``.
    **Validates: Requirements 4.2, 4.3**
    """
    bits, samples = case
    reference = reference_md5(samples, bits)
    assume(other_digest != reference and any(other_digest))
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "audio.flac"
        write_pcm(path, samples, bits, fs, "FLAC")

        patch_flac_md5(path, reference)
        match = verify_flac_md5(open_audio(path))
        assert match.status == Md5Status.MATCH
        assert match.stored_md5_hex == reference.hex()
        assert match.computed_md5_hex == reference.hex()

        patch_flac_md5(path, other_digest)
        mismatch = verify_flac_md5(open_audio(path))
        assert mismatch.status == Md5Status.MISMATCH
        assert mismatch.stored_md5_hex == other_digest.hex()
        assert mismatch.computed_md5_hex == reference.hex()


@st.composite
def padded_audio_cases(draw: st.DrawFn) -> tuple[int, int, np.ndarray]:
    """Draw (b, p, samples) with samples multiples of 2**p, one an odd multiple, within b bits."""
    bits = draw(st.sampled_from([8, 16, 24, 32]))
    padding = draw(st.integers(min_value=0, max_value=bits - 1))
    kept = bits - padding  # bits left after removing the zero padding
    k_min, k_max = -(1 << (kept - 1)), (1 << (kept - 1)) - 1
    channels = draw(st.integers(min_value=1, max_value=3))
    frames = draw(st.integers(min_value=1, max_value=64))
    count = frames * channels

    multipliers = draw(
        st.lists(st.integers(k_min, k_max), min_size=count - 1, max_size=count - 1)
    )
    if kept == 1:
        odd = -1  # the only odd value in {-1, 0}
    else:
        # k_min is even and k_max is odd, so 2j + 1 covers every odd value in range.
        odd = 2 * draw(st.integers(k_min // 2, (k_max - 1) // 2)) + 1
    multipliers.insert(draw(st.integers(0, count - 1)), odd)

    k = np.array(multipliers, dtype=np.int64).reshape(frames, channels)
    return bits, padding, k * (1 << padding)


@given(padded_audio_cases(), sample_rates)
def test_effective_bit_depth_detection(case: tuple[int, int, np.ndarray], fs: int) -> None:
    """Feature: dsp-analysis-engine, Property 6: Effective bit depth detection

    For any container depth b, padding p in [0, b-1], and sample array whose
    values are all multiples of 2^p with at least one odd multiple of 2^p,
    ``analyze_bit_depth`` reports ``padded_bits == p``,
    ``effective_bits == b - p`` and ``is_zero_padded == (p > 0)``.

    **Validates: Requirements 5.1, 5.2, 5.3, 5.4**
    """
    bits, padding, samples = case
    audio = DecodedAudio.from_pcm(samples, fs, bits)

    result = analyze_bit_depth(audio)

    assert result.status == BitDepthStatus.OK
    assert result.container_bits == bits
    assert result.padded_bits == padding
    assert result.effective_bits == bits - padding
    assert result.is_zero_padded == (padding > 0)


# --- Example and edge-case tests --------------------------------------------

_HEX32 = re.compile(r"[0-9a-f]{32}")


def _tone_native(bits: int, frames: int = 2000, channels: int = 2) -> np.ndarray:
    """Deterministic non-silent native-int signal that uses the full bit range."""
    x = sine(440.0, 0.5, frames / 44100, 44100)
    x = np.repeat(x, channels, axis=1)
    return quantize(x, bits, dither="tpdf", seed=1)


def test_flac_with_all_zero_stored_md5_is_not_present(tmp_path: Path) -> None:
    """All-zero STREAMINFO MD5 -> NOT_PRESENT, computed hash still reported.

    Validates: Requirements 4.4
    """
    path = tmp_path / "zero_md5.flac"
    samples = _tone_native(16)
    write_pcm(path, samples, 16, 44100, "FLAC")
    patch_flac_md5(path, bytes(16))

    result = verify_flac_md5(open_audio(path))

    assert result.status == Md5Status.NOT_PRESENT
    assert result.stored_md5_hex is None
    assert result.computed_md5_hex == reference_md5(samples, 16).hex()


def test_wav_md5_is_not_applicable(tmp_path: Path) -> None:
    """WAV has no Stored_MD5 -> NOT_APPLICABLE with nothing computed.

    Validates: Requirements 4.5
    """
    path = tmp_path / "audio.wav"
    write_pcm(path, _tone_native(16), 16, 44100, "WAV")

    result = verify_flac_md5(open_audio(path))

    assert result.status == Md5Status.NOT_APPLICABLE
    assert result.stored_md5_hex is None
    assert result.computed_md5_hex is None


def test_md5_hex_strings_are_32_lowercase_hex_characters(tmp_path: Path) -> None:
    """Stored and computed digests are 32 lowercase hex characters.

    Validates: Requirements 4.6
    """
    path = tmp_path / "audio.flac"
    samples = _tone_native(24)
    write_pcm(path, samples, 24, 48000, "FLAC")
    # A digest with uppercase-prone hex digits (a-f) in every byte position.
    patch_flac_md5(path, bytes([0xAB, 0xCD, 0xEF] * 5 + [0xFA]))

    mismatch = verify_flac_md5(open_audio(path))
    assert mismatch.status == Md5Status.MISMATCH
    assert mismatch.stored_md5_hex is not None and mismatch.computed_md5_hex is not None
    assert _HEX32.fullmatch(mismatch.stored_md5_hex)
    assert _HEX32.fullmatch(mismatch.computed_md5_hex)

    patch_flac_md5(path, reference_md5(samples, 24))
    match = verify_flac_md5(open_audio(path))
    assert match.status == Md5Status.MATCH
    assert match.stored_md5_hex is not None and match.computed_md5_hex is not None
    assert _HEX32.fullmatch(match.stored_md5_hex)
    assert _HEX32.fullmatch(match.computed_md5_hex)


def test_all_zero_samples_are_silent() -> None:
    """All-zero integer samples -> SILENT, effective_bits None, padded_bits 0.

    Validates: Requirements 5.5
    """
    audio = DecodedAudio.from_pcm(np.zeros((500, 2), dtype=np.int32), 44100, 16)

    result = analyze_bit_depth(audio)

    assert result.status == BitDepthStatus.SILENT
    assert result.container_bits == 16
    assert result.effective_bits is None
    assert result.padded_bits == 0
    assert result.is_zero_padded is False


def test_float_audio_bit_depth_is_not_applicable() -> None:
    """Float audio -> NOT_APPLICABLE for bit depth and for MD5.

    Validates: Requirements 5.6
    """
    audio = DecodedAudio.from_pcm(sine(440.0, 0.5, 0.05, 44100), 44100, None)

    result = analyze_bit_depth(audio)

    assert result.status == BitDepthStatus.NOT_APPLICABLE
    assert result.container_bits is None
    assert result.effective_bits is None
    assert result.padded_bits == 0
    assert result.is_zero_padded is False
    assert check_integrity(audio).md5.status == Md5Status.NOT_APPLICABLE


def test_16_bit_audio_zero_padded_in_24_bit_flac_reports_effective_16(
    tmp_path: Path,
) -> None:
    """16-bit content stored in a 24-bit FLAC reports effective depth 16, padding 8.

    Validates: Requirements 5.1, 5.2, 5.3, 5.4
    """
    path = tmp_path / "padded.flac"
    native16 = _tone_native(16)
    write_pcm(path, zero_pad(native16, 16, 24), 24, 44100, "FLAC")

    result = analyze_bit_depth(open_audio(path))

    assert result.status == BitDepthStatus.OK
    assert result.container_bits == 24
    assert result.effective_bits == 16
    assert result.padded_bits == 8
    assert result.is_zero_padded is True


def test_integrity_report_to_dict_is_strict_json(tmp_path: Path) -> None:
    """``check_integrity(...).to_dict()`` serializes with ``allow_nan=False``."""
    flac = tmp_path / "audio.flac"
    write_pcm(flac, zero_pad(_tone_native(16), 16, 24), 24, 44100, "FLAC")
    float_audio = DecodedAudio.from_pcm(sine(440.0, 0.5, 0.05, 44100), 44100, None)
    silent = DecodedAudio.from_pcm(np.zeros((100, 1), dtype=np.int32), 44100, 16)

    for audio in (open_audio(flac), float_audio, silent):
        payload = json.dumps(check_integrity(audio).to_dict(), allow_nan=False)
        assert json.loads(payload)["bit_depth"]["status"] in {
            s.value for s in BitDepthStatus
        }
