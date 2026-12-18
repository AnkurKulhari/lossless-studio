"""Tests for ``backend.dsp.reader``."""

from __future__ import annotations

import shutil
import struct
import tempfile
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
import soundfile as sf
from hypothesis import example, given
from hypothesis import strategies as st
from hypothesis.extra.numpy import arrays
from mutagen.aiff import AIFF
from mutagen.flac import FLAC
from mutagen.id3 import TIT2, TPE1
from mutagen.wave import WAVE

from backend.dsp import reader
from backend.dsp.errors import DecodeError, DecoderUnavailableError, UnsupportedFormatError
from backend.dsp.models import Codec, Container, SampleFormat
from backend.dsp.reader import open_audio, read_metadata, sniff_container
from backend.tests.signals import patch_flac_md5, write_pcm
from backend.tests.strategies import (
    BIT_DEPTHS_BY_CONTAINER,
    channel_counts,
    containers,
    sample_rates,
)

_FFMPEG_AVAILABLE = shutil.which("ffmpeg") is not None


@st.composite
def _pcm_cases(draw: st.DrawFn) -> tuple[str, int, int, np.ndarray]:
    """Draw (container, bits, sample_rate, native int32 array of shape (frames, channels))."""
    container = draw(containers)
    bits = draw(st.sampled_from(BIT_DEPTHS_BY_CONTAINER[container]))
    channels = draw(channel_counts)
    # open_audio decodes multichannel 24-bit ALAC in CAF through ffmpeg, because
    # libsndfile 1.2.2 decodes it incorrectly. Without ffmpeg that combination
    # raises DecoderUnavailableError, so leave it out of the domain (use mono)
    # on such machines; every other combination still runs.
    if container == "CAF" and bits == 24 and channels >= 2 and not _FFMPEG_AVAILABLE:
        channels = 1
    lo, hi = -(2 ** (bits - 1)), 2 ** (bits - 1) - 1
    # Bias towards the boundary values so min/max are exercised in most examples.
    elements = st.one_of(
        st.sampled_from([lo, hi, 0, -1, 1, lo + 1, hi - 1]),
        st.integers(lo, hi),
    )
    frames = draw(st.integers(min_value=1, max_value=512))
    data = draw(arrays(dtype=np.int32, shape=(frames, channels), elements=elements))
    fs = draw(sample_rates)
    return container, bits, fs, data


@given(_pcm_cases())
@example(("WAV", 8, 44100, np.array([[-128], [127], [0]], dtype=np.int32)))
@example(("WAV", 16, 44100, np.array([[-32768, 32767], [32767, -32768]], dtype=np.int32)))
@example(("WAV", 24, 48000, np.array([[-(2**23), 2**23 - 1]], dtype=np.int32)))
@example(("WAV", 32, 48000, np.array([[-(2**31)], [2**31 - 1]], dtype=np.int32)))
@example(("FLAC", 24, 96000, np.array([[-(2**23), 2**23 - 1], [2**23 - 1, -(2**23)]], dtype=np.int32)))
@example(("CAF", 16, 44100, np.array([[-32768, 32767], [32767, -32768]], dtype=np.int32)))
@example(("CAF", 24, 44100, np.array([[-(2**23)], [2**23 - 1]], dtype=np.int32)))
def test_integer_pcm_decode_round_trip(case: tuple[str, int, int, np.ndarray]) -> None:
    """Feature: dsp-analysis-engine, Property 1: Integer PCM decode round trip

    For any integer PCM array with 1-2 channels and a bit depth valid for its
    container (WAV 8/16/24/32, FLAC 8/16/24, CAF-ALAC 16/24), writing it to a
    file and decoding with ``open_audio`` returns identical values as int32 of
    shape (frames, channels).

    **Validates: Requirements 2.1, 2.2**
    """
    container, bits, fs, data = case
    suffix = {"WAV": ".wav", "FLAC": ".flac", "CAF": ".caf"}[container]
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / f"audio{suffix}"
        write_pcm(path, data, bits, fs, container)
        decoded = open_audio(path)

    assert decoded.samples.dtype == np.int32
    assert decoded.samples.shape == data.shape
    np.testing.assert_array_equal(decoded.samples, data)
    assert decoded.metadata.bits_per_sample == bits
    assert decoded.metadata.sample_rate == fs
    assert decoded.metadata.channels == data.shape[1]
    assert decoded.metadata.frames == data.shape[0]


# --- Property 2: Float WAV decode round trip -------------------------------

_FLOAT32_MAX = float(np.finfo(np.float32).max)
_FLOAT32_TINY = float(np.finfo(np.float32).tiny)
_FLOAT32_SUBNORMAL_MIN = float(np.nextafter(np.float32(0), np.float32(1)))

# Finite float32 values: ordinary, beyond +-1.0, extremes, subnormals, signed zero.
_float32_elements = st.one_of(
    st.sampled_from(
        [
            0.0,
            -0.0,
            1.0,
            -1.0,
            1.5,
            -1000.0,
            _FLOAT32_MAX,
            -_FLOAT32_MAX,
            _FLOAT32_TINY,
            -_FLOAT32_TINY,
            _FLOAT32_SUBNORMAL_MIN,
            -_FLOAT32_SUBNORMAL_MIN,
        ]
    ),
    st.floats(
        min_value=-1.0,
        max_value=1.0,
        width=32,
        allow_nan=False,
        allow_infinity=False,
    ),
    st.floats(width=32, allow_nan=False, allow_infinity=False),
)


@st.composite
def _float_cases(draw: st.DrawFn) -> tuple[int, np.ndarray]:
    """Draw (sample_rate, float32 array of shape (frames, channels))."""
    channels = draw(channel_counts)
    frames = draw(st.integers(min_value=1, max_value=512))
    data = draw(arrays(dtype=np.float32, shape=(frames, channels), elements=_float32_elements))
    return draw(sample_rates), data


@given(_float_cases())
@example((44100, np.array([[0.0], [1.0], [-1.0]], dtype=np.float32)))
@example((48000, np.array([[3.5, -7.25], [_FLOAT32_MAX, -_FLOAT32_MAX]], dtype=np.float32)))
@example(
    (
        96000,
        np.array([[_FLOAT32_SUBNORMAL_MIN], [-_FLOAT32_SUBNORMAL_MIN], [_FLOAT32_TINY]], dtype=np.float32),
    )
)
def test_float_wav_decode_round_trip(case: tuple[int, np.ndarray]) -> None:
    """Feature: dsp-analysis-engine, Property 2: Float WAV decode round trip

    For any finite float32 array with 1-2 channels, writing it as an IEEE float
    WAV and decoding with ``open_audio`` returns float64 values exactly equal to
    the written float32 values, shaped (frames, channels), with metadata
    sample format FLOAT and no integer bit depth.

    **Validates: Requirements 2.3**
    """
    fs, data = case
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "audio.wav"
        sf.write(str(path), data, fs, subtype="FLOAT", format="WAV")
        decoded = open_audio(path)

    assert decoded.samples.dtype == np.float64
    assert decoded.samples.shape == data.shape
    np.testing.assert_array_equal(decoded.samples, data.astype(np.float64))
    assert decoded.metadata.sample_format == SampleFormat.FLOAT
    assert decoded.metadata.bits_per_sample is None
    assert decoded.metadata.sample_rate == fs
    assert decoded.metadata.channels == data.shape[1]
    assert decoded.metadata.frames == data.shape[0]


# ---------------------------------------------------------------------------
# Example and edge-case tests
# ---------------------------------------------------------------------------

_FS = 44100


def _noise(frames: int, channels: int, bits: int, seed: int = 1) -> np.ndarray:
    """Native-scale int32 noise of shape (frames, channels)."""
    rng = np.random.default_rng(seed)
    lo, hi = -(2 ** (bits - 1)), 2 ** (bits - 1) - 1
    return rng.integers(lo, hi + 1, size=(frames, channels), dtype=np.int64).astype(np.int32)


def _id3v2_header(size: int, *, footer: bool = False) -> bytes:
    """ID3v2.4 header for a tag body of ``size`` bytes (synchsafe, < 128)."""
    assert size < 128
    flags = 0x10 if footer else 0x00
    return b"ID3\x04\x00" + bytes([flags]) + bytes([0, 0, 0, size])


def _patch_flac_bit_depth(path: Path, bits: int) -> None:
    """Rewrite the 5-bit (bits - 1) field of the STREAMINFO block in place.

    The field spans the low bit of file byte 20 and the high nibble of byte 21
    (after "fLaC", the 4-byte block header, 10 bytes of block/frame sizes, a
    20-bit sample rate and a 3-bit channel count).
    """
    value = bits - 1
    with open(path, "r+b") as fh:
        fh.seek(20)
        b20, b21 = fh.read(2)
        b20 = (b20 & 0xFE) | ((value >> 4) & 0x01)
        b21 = (b21 & 0x0F) | ((value & 0x0F) << 4)
        fh.seek(20)
        fh.write(bytes([b20, b21]))


def _build_wav(path: Path, bits: int, samples: np.ndarray, fs: int = _FS) -> None:
    """Hand-build a PCM WAV whose container depth is ``bits`` (may be non-standard).

    ``samples`` is (frames, channels) native ints; each is written as
    ``ceil(bits / 8)`` little-endian bytes, as the WAV spec requires.
    """
    frames, channels = samples.shape
    width = (bits + 7) // 8
    block_align = channels * width
    data = b"".join(int(v).to_bytes(width, "little", signed=True) for v in samples.reshape(-1))
    fmt = struct.pack("<HHIIHH", 1, channels, fs, fs * block_align, block_align, bits)
    body = b"WAVE" + b"fmt " + struct.pack("<I", len(fmt)) + fmt
    body += b"data" + struct.pack("<I", len(data)) + data
    path.write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)


def _box(box_type: bytes, payload: bytes) -> bytes:
    return struct.pack(">I4s", 8 + len(payload), box_type) + payload


def _build_mp4(
    path: Path,
    *,
    codec: bytes = b"alac",
    bits: int = 16,
    channels: int = 2,
    rate: int = _FS,
    frames: int = 1000,
) -> None:
    """Hand-build the smallest MP4 that mutagen reads stream info from.

    It holds ``ftyp`` and a ``moov`` with one sound track (mdhd, hdlr, stsd).
    There is no ``mdat``, so only the metadata path works. That is enough to
    test ``read_metadata`` and the error paths of ``open_audio`` without ffmpeg.
    """
    cookie = struct.pack(">I", 0) + struct.pack(
        ">IBBBBBBHIII", 4096, 0, bits, 40, 10, 14, channels, 255, 0, 0, rate
    )
    extra = _box(b"alac", cookie) if codec == b"alac" else _box(b"free", b"")
    entry = (
        bytes(6)
        + struct.pack(">H", 1)
        + bytes(8)
        + struct.pack(">HHHHI", channels, bits, 0, 0, rate << 16)
        + extra
    )
    stsd = struct.pack(">II", 0, 1) + _box(codec, entry)
    mdhd = struct.pack(">I", 0) + struct.pack(">IIII", 0, 0, rate, frames) + struct.pack(">HH", 0x55C4, 0)
    hdlr = bytes(8) + b"soun" + bytes(12) + b"\0"
    stbl = _box(b"stbl", _box(b"stsd", stsd))
    mdia = _box(b"mdia", _box(b"mdhd", mdhd) + _box(b"hdlr", hdlr) + _box(b"minf", stbl))
    moov = _box(b"moov", _box(b"trak", mdia))
    ftyp = _box(b"ftyp", b"M4A " + struct.pack(">I", 0) + b"M4A mp42isom")
    path.write_bytes(ftyp + moov)


# --- Container signatures (Requirements 1.1, 1.3, 1.4, 1.5, 1.6) ------------


@pytest.mark.parametrize(
    ("name", "content", "expected"),
    [
        ("flac", b"fLaC" + bytes(60), Container.FLAC),
        ("riff", b"RIFF" + bytes(4) + b"WAVE" + bytes(52), Container.WAV),
        ("rf64", b"RF64" + bytes(4) + b"WAVE" + bytes(52), Container.WAV),
        ("bw64", b"BW64" + bytes(4) + b"WAVE" + bytes(52), Container.WAV),
        ("caf", b"caff" + bytes(60), Container.CAF),
        ("aiff", b"FORM" + bytes(4) + b"AIFF" + bytes(52), Container.AIFF),
        ("aifc", b"FORM" + bytes(4) + b"AIFC" + bytes(52), Container.AIFF),
        ("mp4", struct.pack(">I", 24) + b"ftypM4A " + bytes(52), Container.MP4),
    ],
)
def test_sniff_container_by_magic_signature(
    tmp_path: Path, name: str, content: bytes, expected: Container
) -> None:
    # The extension is deliberately misleading: only the bytes count.
    path = tmp_path / f"{name}.bin"
    path.write_bytes(content)
    assert sniff_container(path) == expected


@pytest.mark.parametrize(
    "content",
    [
        b"",
        b"\x00" * 3,
        b"this is definitely not audio, just text " * 3,
        b"RIFF" + bytes(4) + b"AVI " + bytes(52),  # RIFF but not WAVE
        b"OggS" + bytes(60),
        b"ID3\x04\x00\x00" + bytes([0, 0, 0, 4]) + b"junk" + b"garbage!" * 8,
    ],
    ids=["empty", "short", "text", "riff-avi", "ogg", "id3-then-garbage"],
)
def test_garbage_bytes_raise_unsupported_format(tmp_path: Path, content: bytes) -> None:
    path = tmp_path / "garbage.flac"
    path.write_bytes(content)
    with pytest.raises(UnsupportedFormatError):
        sniff_container(path)
    with pytest.raises(UnsupportedFormatError):
        read_metadata(path)
    with pytest.raises(UnsupportedFormatError):
        open_audio(path)


# --- ID3v2-prefixed files (Requirement 1.2) ---------------------------------


def test_id3_prefixed_flac_is_identified_and_decodes(tmp_path: Path) -> None:
    data = _noise(500, 2, 16)
    plain = tmp_path / "plain.flac"
    write_pcm(plain, data, 16, _FS, "FLAC")
    prefixed = tmp_path / "prefixed.flac"
    prefixed.write_bytes(_id3v2_header(20) + bytes(20) + plain.read_bytes())

    assert sniff_container(prefixed) == Container.FLAC
    np.testing.assert_array_equal(open_audio(prefixed).samples, data)


def test_id3_prefixed_flac_with_footer_flag_is_identified(tmp_path: Path) -> None:
    """The footer flag adds 10 bytes (``3DI`` footer) after the tag body.

    Only container identification is covered here. mutagen's FLAC parser does
    not skip an ID3 footer, so ``read_metadata`` is not expected to work for
    such a file.
    """
    plain = tmp_path / "plain.flac"
    write_pcm(plain, _noise(500, 2, 16), 16, _FS, "FLAC")
    footer = b"3DI\x04\x00\x10" + bytes([0, 0, 0, 20])
    prefixed = tmp_path / "footer.flac"
    prefixed.write_bytes(_id3v2_header(20, footer=True) + bytes(20) + footer + plain.read_bytes())

    assert sniff_container(prefixed) == Container.FLAC


def test_id3_footer_flag_is_what_moves_the_audio_offset(tmp_path: Path) -> None:
    """Without the footer flag the same bytes put 10 footer bytes before ``fLaC``."""
    body = bytes(20) + bytes(10) + b"fLaC" + bytes(60)
    path = tmp_path / "no_flag.flac"
    path.write_bytes(_id3v2_header(20, footer=False) + body)
    with pytest.raises(UnsupportedFormatError):
        sniff_container(path)


# --- Non-ALAC CAF/MP4 (Requirement 1.7) -------------------------------------


@pytest.mark.parametrize("subtype", ["PCM_16", "PCM_24"])
def test_caf_holding_pcm_is_rejected(tmp_path: Path, subtype: str) -> None:
    path = tmp_path / "pcm.caf"
    sf.write(str(path), _noise(200, 2, 16) << 16, _FS, subtype=subtype, format="CAF")
    assert sniff_container(path) == Container.CAF
    with pytest.raises(UnsupportedFormatError):
        read_metadata(path)
    with pytest.raises(UnsupportedFormatError):
        open_audio(path)


def test_mp4_holding_non_alac_codec_is_rejected(tmp_path: Path) -> None:
    path = tmp_path / "aac.m4a"
    _build_mp4(path, codec=b"mp4a")
    assert sniff_container(path) == Container.MP4
    with pytest.raises(UnsupportedFormatError):
        read_metadata(path)
    with pytest.raises(UnsupportedFormatError):
        open_audio(path)


# --- Unsupported bit depths (Requirements 2.8, 2.9, 2.10) -------------------


def test_flac_with_patched_20_bit_streaminfo_is_rejected(tmp_path: Path) -> None:
    path = tmp_path / "bits20.flac"
    write_pcm(path, _noise(500, 2, 24), 24, _FS, "FLAC")
    _patch_flac_bit_depth(path, 20)
    # The patch took effect and nothing else changed.
    assert FLAC(str(path)).info.bits_per_sample == 20
    with pytest.raises(UnsupportedFormatError):
        read_metadata(path)
    with pytest.raises(UnsupportedFormatError):
        open_audio(path)


def test_flac_bit_depth_patch_helper_round_trips_supported_depths(tmp_path: Path) -> None:
    path = tmp_path / "bits.flac"
    write_pcm(path, _noise(500, 2, 16), 16, _FS, "FLAC")
    for bits in (8, 24, 16):
        _patch_flac_bit_depth(path, bits)
        assert FLAC(str(path)).info.bits_per_sample == bits
        assert FLAC(str(path)).info.channels == 2
        assert FLAC(str(path)).info.sample_rate == _FS


@pytest.mark.parametrize("bits", [20, 12])
def test_wav_with_unsupported_integer_bit_depth_is_rejected(tmp_path: Path, bits: int) -> None:
    path = tmp_path / f"bits{bits}.wav"
    _build_wav(path, bits, _noise(100, 2, bits))
    assert sniff_container(path) == Container.WAV
    with pytest.raises(UnsupportedFormatError):
        read_metadata(path)
    with pytest.raises(UnsupportedFormatError):
        open_audio(path)


def test_caf_alac_20_is_rejected(tmp_path: Path) -> None:
    """libsndfile can write ALAC_20, so the fixture is a genuine CAF file."""
    path = tmp_path / "alac20.caf"
    sf.write(str(path), _noise(500, 2, 20) << 12, _FS, subtype="ALAC_20", format="CAF")
    assert sf.info(str(path)).subtype == "ALAC_20"
    with pytest.raises(UnsupportedFormatError):
        read_metadata(path)
    with pytest.raises(UnsupportedFormatError):
        open_audio(path)


@pytest.mark.parametrize("bits", [20, 32])
def test_mp4_alac_with_unsupported_bit_depth_is_rejected(tmp_path: Path, bits: int) -> None:
    path = tmp_path / f"alac{bits}.m4a"
    _build_mp4(path, bits=bits)
    with pytest.raises(UnsupportedFormatError):
        read_metadata(path)


# --- Decode errors (Requirement 2.7) ----------------------------------------


def test_truncated_flac_raises_decode_error_with_path(tmp_path: Path) -> None:
    full = tmp_path / "full.flac"
    write_pcm(full, _noise(20000, 2, 16), 16, _FS, "FLAC")
    path = tmp_path / "truncated.flac"
    path.write_bytes(full.read_bytes()[: full.stat().st_size // 2])

    with pytest.raises(DecodeError) as excinfo:
        open_audio(path)
    assert excinfo.value.path == path
    assert excinfo.value.message
    assert str(path) in str(excinfo.value)


def test_flac_with_unparseable_header_raises_decode_error(tmp_path: Path) -> None:
    path = tmp_path / "broken.flac"
    path.write_bytes(b"fLaC" + b"\xff" * 10)
    with pytest.raises(DecodeError) as excinfo:
        open_audio(path)
    assert excinfo.value.path == path


def _completed(returncode: int = 0, stdout: bytes = b"", stderr: bytes = b"") -> SimpleNamespace:
    return SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)


def test_ffmpeg_nonzero_exit_raises_decode_error_with_path_and_message(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "x.m4a"
    monkeypatch.setattr(shutil, "which", lambda *_a, **_k: "/usr/bin/ffmpeg")
    monkeypatch.setattr(
        reader.subprocess, "run", lambda *_a, **_k: _completed(1, b"", b"moov atom not found")
    )
    with pytest.raises(DecodeError) as excinfo:
        reader._ffmpeg_decode(path, 2)
    assert excinfo.value.path == path
    assert "moov atom not found" in excinfo.value.message


def test_ffmpeg_output_not_a_whole_number_of_frames_raises_decode_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "x.m4a"
    monkeypatch.setattr(shutil, "which", lambda *_a, **_k: "/usr/bin/ffmpeg")
    # 12 bytes is 3 samples: not a multiple of 4 bytes x 2 channels.
    monkeypatch.setattr(reader.subprocess, "run", lambda *_a, **_k: _completed(0, bytes(12)))
    with pytest.raises(DecodeError) as excinfo:
        reader._ffmpeg_decode(path, 2)
    assert excinfo.value.path == path


def test_ffmpeg_is_invoked_with_an_argument_list_and_no_shell(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "name with spaces; rm -rf.m4a"
    calls: list[tuple[tuple, dict]] = []

    def fake_run(*args, **kwargs):
        calls.append((args, kwargs))
        return _completed(0, np.arange(6, dtype="<i4").tobytes())

    monkeypatch.setattr(shutil, "which", lambda *_a, **_k: "/usr/bin/ffmpeg")
    monkeypatch.setattr(reader.subprocess, "run", fake_run)

    out = reader._ffmpeg_decode(path, 2)

    (cmd,), kwargs = calls[0]
    assert isinstance(cmd, list)
    assert cmd[0] == "ffmpeg"
    assert str(path) in cmd
    assert not kwargs.get("shell", False)
    assert out.shape == (3, 2)
    assert out.dtype == np.int32
    np.testing.assert_array_equal(out, np.arange(6, dtype=np.int32).reshape(3, 2))


# --- ffmpeg availability and routing (Requirement 2.5) ----------------------


def test_mp4_alac_without_ffmpeg_raises_decoder_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "alac.m4a"
    _build_mp4(path)
    monkeypatch.setattr(shutil, "which", lambda *_a, **_k: None)
    with pytest.raises(DecoderUnavailableError):
        open_audio(path)


def test_multichannel_24_bit_caf_alac_is_routed_through_ffmpeg(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """libsndfile 1.2.2 mis-decodes 24-bit multichannel ALAC, so open_audio avoids it."""
    path = tmp_path / "stereo24.caf"
    data = _noise(300, 2, 24)
    write_pcm(path, data, 24, _FS, "CAF")

    # Without ffmpeg the file is not silently decoded by libsndfile.
    monkeypatch.setattr(shutil, "which", lambda *_a, **_k: None)
    with pytest.raises(DecoderUnavailableError):
        open_audio(path)

    # With a stand-in decoder, its left-aligned output is shifted to Native_Scale.
    calls: list[tuple[Path, int]] = []

    def fake_ffmpeg_decode(p: Path, channels: int) -> np.ndarray:
        calls.append((p, channels))
        return (data.astype(np.int64) << 8).astype(np.int32)

    monkeypatch.setattr(reader, "_ffmpeg_decode", fake_ffmpeg_decode)
    decoded = open_audio(path)

    assert calls == [(path, 2)]
    np.testing.assert_array_equal(decoded.samples, data)
    assert decoded.metadata.sample_rate == _FS
    assert decoded.metadata.warnings == ()


@pytest.mark.parametrize(("bits", "channels"), [(16, 2), (24, 1)])
def test_other_caf_alac_layouts_do_not_use_ffmpeg(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, bits: int, channels: int
) -> None:
    path = tmp_path / "alac.caf"
    data = _noise(300, channels, bits)
    write_pcm(path, data, bits, _FS, "CAF")

    def fail(*_a, **_k):
        raise AssertionError("ffmpeg must not be used for this layout")

    monkeypatch.setattr(reader, "_ffmpeg_decode", fail)
    np.testing.assert_array_equal(open_audio(path).samples, data)


def test_mp4_alac_is_decoded_through_ffmpeg_and_shifted_to_native_scale(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "alac.m4a"
    data = _noise(1000, 2, 24)
    _build_mp4(path, bits=24, channels=2, frames=1000)
    monkeypatch.setattr(
        reader, "_ffmpeg_decode", lambda p, ch: (data.astype(np.int64) << 8).astype(np.int32)
    )

    decoded = open_audio(path)

    np.testing.assert_array_equal(decoded.samples, data)
    assert decoded.metadata.container == Container.MP4
    assert decoded.metadata.sample_rate == _FS
    assert decoded.metadata.warnings == ()


# --- Metadata fields (Requirements 3.1-3.4) ---------------------------------


def test_wav_metadata_fields(tmp_path: Path) -> None:
    path = tmp_path / "a.wav"
    write_pcm(path, _noise(4410, 2, 24), 24, _FS, "WAV")
    meta = read_metadata(path)

    assert meta.path == path
    assert meta.container == Container.WAV
    assert meta.codec == Codec.PCM
    assert meta.sample_rate == _FS
    assert meta.channels == 2
    assert meta.bits_per_sample == 24
    assert meta.sample_format == SampleFormat.INT
    assert meta.frames == 4410
    assert meta.duration_s == pytest.approx(0.1)
    assert meta.file_size_bytes == path.stat().st_size
    assert meta.flac_md5 is None
    assert meta.warnings == ()


def test_float_wav_metadata_has_no_integer_bit_depth(tmp_path: Path) -> None:
    path = tmp_path / "float.wav"
    sf.write(str(path), np.zeros((100, 1), dtype=np.float32), 48000, subtype="FLOAT", format="WAV")
    meta = read_metadata(path)
    assert meta.sample_format == SampleFormat.FLOAT
    assert meta.bits_per_sample is None
    assert meta.sample_rate == 48000


def test_flac_metadata_fields(tmp_path: Path) -> None:
    path = tmp_path / "a.flac"
    write_pcm(path, _noise(9600, 1, 24), 24, 96000, "FLAC")
    meta = read_metadata(path)

    assert meta.container == Container.FLAC
    assert meta.codec == Codec.FLAC
    assert meta.sample_rate == 96000
    assert meta.channels == 1
    assert meta.bits_per_sample == 24
    assert meta.sample_format == SampleFormat.INT
    assert meta.frames == 9600
    assert meta.duration_s == pytest.approx(0.1)
    assert meta.file_size_bytes == path.stat().st_size


def test_caf_alac_metadata_fields(tmp_path: Path) -> None:
    path = tmp_path / "a.caf"
    write_pcm(path, _noise(4800, 2, 16), 16, 48000, "CAF")
    meta = read_metadata(path)

    assert meta.container == Container.CAF
    assert meta.codec == Codec.ALAC
    assert meta.sample_rate == 48000
    assert meta.channels == 2
    assert meta.bits_per_sample == 16
    assert meta.sample_format == SampleFormat.INT
    assert meta.frames == 4800
    assert meta.duration_s == pytest.approx(0.1)
    assert meta.file_size_bytes == path.stat().st_size
    assert meta.flac_md5 is None


@pytest.mark.parametrize("bits", [16, 24])
def test_mp4_alac_metadata_fields(tmp_path: Path, bits: int) -> None:
    """A hand-built ``ftyp``/``moov`` file stands in for ffmpeg-made ``.m4a`` files."""
    path = tmp_path / "a.m4a"
    _build_mp4(path, bits=bits, channels=2, rate=48000, frames=4800)
    meta = read_metadata(path)

    assert meta.container == Container.MP4
    assert meta.codec == Codec.ALAC
    assert meta.sample_rate == 48000
    assert meta.channels == 2
    assert meta.bits_per_sample == bits
    assert meta.sample_format == SampleFormat.INT
    assert meta.frames == 4800
    assert meta.duration_s == pytest.approx(0.1)
    assert meta.file_size_bytes == path.stat().st_size
    assert meta.flac_md5 is None


def test_flac_stored_md5_is_read_back_as_16_bytes(tmp_path: Path) -> None:
    path = tmp_path / "md5.flac"
    write_pcm(path, _noise(500, 2, 16), 16, _FS, "FLAC")
    digest = bytes(range(1, 17))
    patch_flac_md5(path, digest)

    md5 = read_metadata(path).flac_md5
    assert md5 == digest
    assert isinstance(md5, bytes)
    assert len(md5) == 16


def test_flac_all_zero_md5_reads_back_as_none(tmp_path: Path) -> None:
    path = tmp_path / "zero.flac"
    write_pcm(path, _noise(500, 2, 16), 16, _FS, "FLAC")
    patch_flac_md5(path, bytes(16))
    assert read_metadata(path).flac_md5 is None


def test_flac_md5_with_leading_zero_bytes_keeps_16_byte_width(tmp_path: Path) -> None:
    path = tmp_path / "lead.flac"
    write_pcm(path, _noise(500, 2, 16), 16, _FS, "FLAC")
    digest = bytes(15) + b"\x01"
    patch_flac_md5(path, digest)
    assert read_metadata(path).flac_md5 == digest


def test_mixed_case_vorbis_comment_keys_are_read_as_lowercase(tmp_path: Path) -> None:
    path = tmp_path / "tags.flac"
    write_pcm(path, _noise(500, 2, 16), 16, _FS, "FLAC")
    audio = FLAC(str(path))
    audio["ARTIST"] = ["First", "Second"]
    audio["Title"] = "Song"
    audio["TrackNumber"] = "3"
    audio.save()

    tags = read_metadata(path).tags
    assert tags["artist"] == ("First", "Second")
    assert tags["title"] == ("Song",)
    assert tags["tracknumber"] == ("3",)
    assert all(key == key.lower() for key in tags)


def test_wav_id3_tag_keys_are_lowercase(tmp_path: Path) -> None:
    path = tmp_path / "tags.wav"
    write_pcm(path, _noise(500, 2, 16), 16, _FS, "WAV")
    audio = WAVE(str(path))
    audio.add_tags()
    audio.tags.add(TIT2(encoding=3, text=["Song"]))
    audio.tags.add(TPE1(encoding=3, text=["Band"]))
    audio.save()

    tags = read_metadata(path).tags
    assert tags["tit2"] == ("Song",)
    assert tags["tpe1"] == ("Band",)


def test_normalize_tags_merges_keys_that_differ_only_in_case() -> None:
    tags = reader._normalize_tags([("Artist", ["a"]), ("ARTIST", ["b"]), ("covr", [b"img"])])
    assert tags == {"artist": ("a", "b")}


# --- Reconciliation of decoder and metadata values (Requirement 3.5) --------


def _wav_meta(tmp_path: Path):
    path = tmp_path / "meta.wav"
    write_pcm(path, _noise(1000, 2, 16), 16, _FS, "WAV")
    return read_metadata(path)


def test_reconcile_keeps_decoder_values_and_records_warnings(tmp_path: Path) -> None:
    meta = _wav_meta(tmp_path)
    result = reader._reconcile_metadata(meta, sample_rate=48000, channels=1, frames=500)

    assert result.sample_rate == 48000
    assert result.channels == 1
    assert result.frames == 500
    assert result.duration_s == pytest.approx(500 / 48000)
    assert len(result.warnings) == 3
    joined = " ".join(result.warnings)
    assert "sample rate" in joined
    assert "channel" in joined
    assert "frame" in joined
    # Fields the decoder says nothing about are untouched.
    assert result.bits_per_sample == meta.bits_per_sample
    assert result.container == meta.container


def test_reconcile_without_disagreement_returns_metadata_unchanged(tmp_path: Path) -> None:
    meta = _wav_meta(tmp_path)
    same = reader._reconcile_metadata(
        meta, sample_rate=meta.sample_rate, channels=meta.channels, frames=meta.frames
    )
    assert same is meta
    # ffmpeg reports no sample rate; that is not a disagreement.
    assert reader._reconcile_metadata(
        meta, sample_rate=None, channels=meta.channels, frames=meta.frames
    ) is meta


def test_open_audio_prefers_decoder_values_over_disagreeing_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "a.wav"
    data = _noise(1000, 2, 16)
    write_pcm(path, data, 16, _FS, "WAV")
    real_read_metadata = reader.read_metadata
    monkeypatch.setattr(
        reader,
        "read_metadata",
        lambda p: replace(real_read_metadata(p), sample_rate=22050, channels=1, frames=5),
    )

    decoded = open_audio(path)

    np.testing.assert_array_equal(decoded.samples, data)
    assert decoded.metadata.sample_rate == _FS
    assert decoded.metadata.channels == 2
    assert decoded.metadata.frames == 1000
    assert len(decoded.metadata.warnings) == 3


def test_truncated_wav_reports_frame_count_warning(tmp_path: Path) -> None:
    """The header claims more frames than the file holds; libsndfile reads what exists."""
    full = tmp_path / "full.wav"
    write_pcm(full, _noise(20000, 2, 16), 16, _FS, "WAV")
    path = tmp_path / "truncated.wav"
    path.write_bytes(full.read_bytes()[: full.stat().st_size // 2])

    decoded = open_audio(path)

    assert 0 < decoded.metadata.frames < 20000
    assert decoded.samples.shape == (decoded.metadata.frames, 2)
    assert decoded.metadata.sample_rate == _FS
    assert any("frame count" in w for w in decoded.metadata.warnings)


# --- AIFF / AIFF-C ------------------------------------------------------------


@pytest.mark.parametrize("suffix", [".aiff", ".aif", ".bin"])
@pytest.mark.parametrize("bits", [8, 16, 24, 32])
@pytest.mark.parametrize("channels", [1, 2])
def test_aiff_pcm_round_trips_bit_exactly(tmp_path: Path, suffix: str, bits: int, channels: int) -> None:
    """AIFF is big-endian PCM; the decoder must return the native-scale samples that were written."""
    data = _noise(1000, channels, bits)
    path = tmp_path / f"t{suffix}"
    subtype = {8: "PCM_S8", 16: "PCM_16", 24: "PCM_24", 32: "PCM_32"}[bits]
    sf.write(str(path), data << (32 - bits), _FS, subtype=subtype, format="AIFF")
    assert sniff_container(path) == Container.AIFF
    audio = open_audio(path)
    assert audio.samples.dtype == np.int32
    np.testing.assert_array_equal(audio.samples, data)
    m = audio.metadata
    assert (m.container, m.codec) == (Container.AIFF, Codec.PCM)
    assert (m.sample_rate, m.channels, m.frames, m.bits_per_sample) == (_FS, channels, 1000, bits)
    assert m.sample_format == SampleFormat.INT and m.warnings == ()


def test_aiff_c_little_endian_pcm_is_decoded(tmp_path: Path) -> None:
    """Apple's 'sowt' AIFF-C stores little-endian PCM."""
    data = _noise(500, 2, 16)
    path = tmp_path / "t.aifc"
    sf.write(str(path), data << 16, _FS, subtype="PCM_16", format="AIFF", endian="LITTLE")
    assert sniff_container(path) == Container.AIFF
    np.testing.assert_array_equal(open_audio(path).samples, data)


def test_float_aiff_has_no_integer_bit_depth(tmp_path: Path) -> None:
    path = tmp_path / "float.aiff"
    x = np.linspace(-1, 1, 400, dtype=np.float32)[:, None]
    sf.write(str(path), x, 48000, subtype="FLOAT", format="AIFF")
    audio = open_audio(path)
    assert audio.metadata.sample_format == SampleFormat.FLOAT
    assert audio.metadata.bits_per_sample is None
    np.testing.assert_allclose(audio.samples[:, 0], x[:, 0], atol=1e-7)


def test_aiff_id3_tags_are_read(tmp_path: Path) -> None:
    path = tmp_path / "tagged.aiff"
    sf.write(str(path), _noise(300, 2, 16) << 16, _FS, subtype="PCM_16", format="AIFF")
    audio = AIFF(str(path))
    audio.add_tags()
    audio.tags.add(TIT2(encoding=3, text=["Aria"]))
    audio.tags.add(TPE1(encoding=3, text=["Kimiko"]))
    audio.save()
    meta = read_metadata(path)
    assert meta.tags["tit2"] == ("Aria",)
    assert meta.tags["tpe1"] == ("Kimiko",)
    assert meta.warnings == ()


def test_aiff_c_with_lossy_codec_is_rejected(tmp_path: Path) -> None:
    path = tmp_path / "ulaw.aifc"
    sf.write(str(path), _noise(400, 1, 16) << 16, 8000, subtype="ULAW", format="AIFF")
    assert sniff_container(path) == Container.AIFF
    with pytest.raises(UnsupportedFormatError):
        read_metadata(path)


def test_truncated_aiff_is_reported_as_a_frame_count_mismatch(tmp_path: Path) -> None:
    """libsndfile reads what is there; the header's declared length exposes the cut."""
    path = tmp_path / "t.aiff"
    sf.write(str(path), _noise(4000, 2, 16) << 16, _FS, subtype="PCM_16", format="AIFF")
    path.write_bytes(path.read_bytes()[:3000])
    assert read_metadata(path).frames == 4000
    audio = open_audio(path)
    assert audio.samples.shape[0] < 4000
    assert any("frame count mismatch" in w for w in audio.metadata.warnings)
