"""Audio reader: container sniffing, metadata, and decoding.

Containers are identified by magic bytes, never by file extension.
"""

from __future__ import annotations

import shutil
import struct
import subprocess
from collections.abc import Iterable
from dataclasses import replace
from pathlib import Path
from typing import Any

import mutagen
import numpy as np
import soundfile as sf
from mutagen.aiff import AIFF
from mutagen.flac import FLAC
from mutagen.id3 import Frame
from mutagen.mp4 import MP4
from mutagen.wave import WAVE

from backend.dsp.errors import DecodeError, DecoderUnavailableError, UnsupportedFormatError
from backend.dsp.models import AudioMetadata, Codec, Container, DecodedAudio, SampleFormat

# ---------------------------------------------------------------------------
# Container sniffing
# ---------------------------------------------------------------------------

_SNIFF_BYTES = 64
_ID3_HEADER_LEN = 10
_ID3_FOOTER_LEN = 10
_ID3_FOOTER_FLAG = 0x10  # bit 4 of the ID3v2 flags byte
_RIFF_MAGICS = (b"RIFF", b"RF64", b"BW64")
_AIFF_FORMS = (b"AIFF", b"AIFC")  # FORM type of AIFF and AIFF-C files


def _id3v2_total_size(head: bytes) -> int | None:
    """Return the total byte length of a leading ID3v2 tag, or ``None``.

    Total length is the 10-byte header, the 28-bit synchsafe tag size, and a
    further 10 bytes when the footer flag is set. ``None`` means ``head`` does
    not start with a well-formed ID3v2 header.
    """
    if len(head) < _ID3_HEADER_LEN or head[:3] != b"ID3":
        return None
    size_bytes = head[6:10]
    if any(b & 0x80 for b in size_bytes):  # synchsafe bytes keep bit 7 clear
        return None
    size = (
        (size_bytes[0] << 21)
        | (size_bytes[1] << 14)
        | (size_bytes[2] << 7)
        | size_bytes[3]
    )
    total = _ID3_HEADER_LEN + size
    if head[5] & _ID3_FOOTER_FLAG:
        total += _ID3_FOOTER_LEN
    return total


def _match_signature(head: bytes) -> Container | None:
    """Match container magic bytes at the start of ``head``."""
    if head[:4] == b"fLaC":
        return Container.FLAC
    if head[:4] in _RIFF_MAGICS and head[8:12] == b"WAVE":
        return Container.WAV
    if head[:4] == b"caff":
        return Container.CAF
    if head[:4] == b"FORM" and head[8:12] in _AIFF_FORMS:
        return Container.AIFF
    if head[4:8] == b"ftyp":
        return Container.MP4
    return None


def sniff_container(path: Path) -> Container:
    """Identify the container of ``path`` from its leading bytes.

    A leading ID3v2 tag is skipped (once) before matching. Raises
    ``UnsupportedFormatError`` when no known signature matches.
    """
    path = Path(path)
    with path.open("rb") as fh:
        head = fh.read(_SNIFF_BYTES)
        id3_size = _id3v2_total_size(head)
        if id3_size is not None:
            fh.seek(id3_size)
            head = fh.read(_SNIFF_BYTES)

    container = _match_signature(head)
    if container is None:
        raise UnsupportedFormatError(f"{path}: unrecognized container signature")
    return container


# ---------------------------------------------------------------------------
# Metadata
# ---------------------------------------------------------------------------

_FLAC_BITS = frozenset({8, 16, 24})
_WAV_INT_BITS = frozenset({8, 16, 24, 32})
_ALAC_BITS = frozenset({16, 24})
_WAV_FORMAT_FLOAT = 3  # WAVE_FORMAT_IEEE_FLOAT
_SF_FLOAT_SUBTYPES = frozenset({"FLOAT", "DOUBLE"})
# libsndfile integer PCM subtype -> bits per sample
_SF_PCM_BITS = {"PCM_U8": 8, "PCM_S8": 8, "PCM_16": 16, "PCM_24": 24, "PCM_32": 32}
_SF_ALAC_BITS = {"ALAC_16": 16, "ALAC_20": 20, "ALAC_24": 24, "ALAC_32": 32}


def _try_soundfile_info(path: Path) -> tuple[Any | None, Exception | None]:
    """Return ``(sf.info(path), None)`` or ``(None, error)`` without raising."""
    try:
        return sf.info(str(path)), None
    except (sf.LibsndfileError, RuntimeError, OSError) as exc:
        return None, exc


def _open_mutagen(path: Path, kind: type) -> Any:
    """Open ``path`` with ``mutagen.File`` restricted to ``kind``.

    Returns ``None`` when mutagen cannot parse the file.
    """
    try:
        return mutagen.File(str(path), options=[kind])
    except (mutagen.MutagenError, struct.error, EOFError):
        return None


def _frames_from_length(length_s: float, sample_rate: int) -> int:
    return int(round(length_s * sample_rate))


def _tag_value_to_str(value: Any) -> str | None:
    """Convert one tag value to text; ``None`` for binary payloads."""
    if isinstance(value, str):
        return value
    if isinstance(value, (bytes, bytearray)):
        try:
            return bytes(value).decode("utf-8")
        except UnicodeDecodeError:
            return None
    if isinstance(value, bool):
        return str(int(value))
    if isinstance(value, tuple) and all(isinstance(v, int) for v in value):
        return "/".join(str(v) for v in value)  # MP4 trkn/disk: (number, total)
    return str(value)


def _normalize_tags(items: Iterable[tuple[Any, Any]]) -> dict[str, tuple[str, ...]]:
    """Normalize ``(key, values)`` pairs to lowercase keys and string tuples.

    ID3 frames contribute their ``text`` list; frames without text (pictures
    and other binary frames) and the MP4 ``covr`` atom are skipped. Keys that
    collapse together after lowercasing are merged in order.
    """
    tags: dict[str, list[str]] = {}
    for key, raw in items:
        key = str(key).lower()
        if key == "covr":
            continue
        if isinstance(raw, Frame):
            raw = getattr(raw, "text", None)
            if raw is None:
                continue
            if isinstance(raw, str):  # USLT and similar frames hold one string, not a list
                raw = [raw]
        elif isinstance(raw, (str, bytes, bytearray, bool, int)):
            raw = [raw]
        values = [t for t in map(_tag_value_to_str, raw) if t is not None]
        if values:
            tags.setdefault(key, []).extend(values)
    return {k: tuple(v) for k, v in tags.items()}


def _flac_md5(md5_signature: int) -> bytes | None:
    """16 big-endian bytes of the STREAMINFO MD5, or ``None`` when unset (0)."""
    if md5_signature == 0:
        return None
    return int(md5_signature).to_bytes(16, "big")


def _read_flac(path: Path, size: int) -> AudioMetadata:
    audio = _open_mutagen(path, FLAC)
    if audio is None:
        raise DecodeError(path, "unable to parse FLAC metadata")
    info = audio.info
    bits = int(info.bits_per_sample)
    if bits not in _FLAC_BITS:
        raise UnsupportedFormatError(
            f"{path}: unsupported FLAC bit depth {bits} (supported: 8, 16, 24)"
        )
    rate = int(info.sample_rate)
    frames = int(info.total_samples)
    return AudioMetadata(
        path=path,
        container=Container.FLAC,
        codec=Codec.FLAC,
        sample_rate=rate,
        channels=int(info.channels),
        bits_per_sample=bits,
        sample_format=SampleFormat.INT,
        frames=frames,
        duration_s=frames / rate if rate else 0.0,
        file_size_bytes=size,
        flac_md5=_flac_md5(int(info.md5_signature)),
        tags=_normalize_tags(audio.tags.items()) if audio.tags else {},
        warnings=(),
    )


def _read_wav(path: Path, size: int) -> AudioMetadata:
    warnings: list[str] = []
    sf_info, sf_error = _try_soundfile_info(path)
    wave = _open_mutagen(path, WAVE)

    if wave is not None:
        rate = int(wave.info.sample_rate)
        channels = int(wave.info.channels)
        frames = _frames_from_length(wave.info.length, rate)
        declared_bits: int | None = int(wave.info.bits_per_sample)
        tags = _normalize_tags(wave.tags.items()) if wave.tags else {}
    elif sf_info is not None:
        # e.g. RF64/BW64, which mutagen does not parse.
        rate, channels, frames = sf_info.samplerate, sf_info.channels, sf_info.frames
        declared_bits = None
        tags = {}
        warnings.append("mutagen could not parse WAV header; used libsndfile values")
    else:
        raise DecodeError(path, f"unable to parse WAV header: {sf_error}")

    if sf_info is not None:
        subtype = sf_info.subtype
        is_float = subtype in _SF_FLOAT_SUBTYPES
        if not is_float and subtype not in _SF_PCM_BITS:
            raise UnsupportedFormatError(f"{path}: unsupported WAV encoding {subtype}")
        if declared_bits is None:
            declared_bits = _SF_PCM_BITS.get(subtype)
    else:
        # libsndfile rejected the file. An out-of-range integer depth is an
        # unsupported format; anything else is a decode failure.
        is_float = wave.info.audio_format == _WAV_FORMAT_FLOAT
        if not is_float and declared_bits not in _WAV_INT_BITS:
            raise UnsupportedFormatError(
                f"{path}: unsupported WAV bit depth {declared_bits} "
                "(supported integer depths: 8, 16, 24, 32)"
            )
        raise DecodeError(path, str(sf_error))

    bits: int | None = None
    if not is_float:
        if declared_bits not in _WAV_INT_BITS:
            raise UnsupportedFormatError(
                f"{path}: unsupported WAV bit depth {declared_bits} "
                "(supported integer depths: 8, 16, 24, 32)"
            )
        bits = declared_bits

    return AudioMetadata(
        path=path,
        container=Container.WAV,
        codec=Codec.PCM,
        sample_rate=rate,
        channels=channels,
        bits_per_sample=bits,
        sample_format=SampleFormat.FLOAT if is_float else SampleFormat.INT,
        frames=frames,
        duration_s=frames / rate if rate else 0.0,
        file_size_bytes=size,
        flac_md5=None,
        tags=tags,
        warnings=tuple(warnings),
    )


def _read_aiff(path: Path, size: int) -> AudioMetadata:
    """AIFF and AIFF-C PCM (integer or float). Tags come from the ``ID3 `` chunk."""
    sf_info, sf_error = _try_soundfile_info(path)
    if sf_info is None:
        raise DecodeError(path, f"unable to parse AIFF header: {sf_error}")
    subtype = sf_info.subtype
    is_float = subtype in _SF_FLOAT_SUBTYPES
    if not is_float and subtype not in _SF_PCM_BITS:
        # AIFF-C can also carry u-law, A-law, IMA ADPCM and other lossy codecs.
        raise UnsupportedFormatError(f"{path}: unsupported AIFF encoding {subtype}")
    bits: int | None = None if is_float else _SF_PCM_BITS[subtype]

    warnings: list[str] = []
    audio = _open_mutagen(path, AIFF)
    if audio is not None and audio.tags:
        tags = _normalize_tags(audio.tags.items())
    else:
        tags = {}
        if audio is None:
            warnings.append("mutagen could not parse AIFF header; tags unavailable")

    rate = sf_info.samplerate
    # libsndfile clamps its frame count to the bytes present, so a cut-off file
    # would look valid. Prefer the count the header declares (as WAV does);
    # ``open_audio`` then reports any shortfall as a frame count mismatch.
    frames = _frames_from_length(audio.info.length, rate) if audio is not None else sf_info.frames
    return AudioMetadata(
        path=path,
        container=Container.AIFF,
        codec=Codec.PCM,
        sample_rate=rate,
        channels=sf_info.channels,
        bits_per_sample=bits,
        sample_format=SampleFormat.FLOAT if is_float else SampleFormat.INT,
        frames=frames,
        duration_s=frames / rate if rate else 0.0,
        file_size_bytes=size,
        flac_md5=None,
        tags=tags,
        warnings=tuple(warnings),
    )


def _caf_format_id(path: Path) -> bytes | None:
    """Read the CAF ``desc`` chunk format ID (e.g. ``b"alac"``), if present."""
    with path.open("rb") as fh:
        head = fh.read(8)  # "caff", version, flags
        if len(head) < 8 or head[:4] != b"caff":
            return None
        chunk = fh.read(12)  # type (4) + size (8)
        if len(chunk) < 12 or chunk[:4] != b"desc":
            return None
        desc = fh.read(12)  # sample rate (8) + format ID (4)
        if len(desc) < 12:
            return None
        return desc[8:12]


def _read_caf(path: Path, size: int) -> AudioMetadata:
    sf_info, sf_error = _try_soundfile_info(path)
    if sf_info is None:
        # libsndfile only opens PCM and ALAC CAF files, so a failure may mean
        # another codec rather than a damaged ALAC file.
        format_id = _caf_format_id(path)
        if format_id is not None and format_id != b"alac":
            raise UnsupportedFormatError(
                f"{path}: CAF codec {format_id.decode('ascii', 'replace')!r} is not ALAC"
            ) from sf_error
        raise DecodeError(path, str(sf_error))

    subtype = sf_info.subtype
    if subtype not in _SF_ALAC_BITS:
        raise UnsupportedFormatError(f"{path}: CAF codec {subtype} is not ALAC")
    bits = _SF_ALAC_BITS[subtype]
    if bits not in _ALAC_BITS:
        raise UnsupportedFormatError(
            f"{path}: unsupported ALAC bit depth {bits} (supported: 16, 24)"
        )
    rate, frames = sf_info.samplerate, sf_info.frames
    return AudioMetadata(
        path=path,
        container=Container.CAF,
        codec=Codec.ALAC,
        sample_rate=rate,
        channels=sf_info.channels,
        bits_per_sample=bits,
        sample_format=SampleFormat.INT,
        frames=frames,
        duration_s=frames / rate if rate else 0.0,
        file_size_bytes=size,
        flac_md5=None,
        tags={},
        warnings=(),
    )


def _read_mp4(path: Path, size: int) -> AudioMetadata:
    try:
        audio = mutagen.File(str(path), options=[MP4])
    except (mutagen.MutagenError, struct.error, EOFError) as exc:
        raise DecodeError(path, f"unable to parse MP4 metadata: {exc}") from exc
    if audio is None:
        raise DecodeError(path, "unable to parse MP4 metadata")
    info = audio.info
    codec = str(info.codec)
    if codec != "alac":
        raise UnsupportedFormatError(f"{path}: MP4 codec {codec!r} is not ALAC")
    bits = int(info.bits_per_sample)
    if bits not in _ALAC_BITS:
        raise UnsupportedFormatError(
            f"{path}: unsupported ALAC bit depth {bits} (supported: 16, 24)"
        )
    rate = int(info.sample_rate)
    frames = _frames_from_length(info.length, rate)
    return AudioMetadata(
        path=path,
        container=Container.MP4,
        codec=Codec.ALAC,
        sample_rate=rate,
        channels=int(info.channels),
        bits_per_sample=bits,
        sample_format=SampleFormat.INT,
        frames=frames,
        duration_s=frames / rate if rate else 0.0,
        file_size_bytes=size,
        flac_md5=None,
        tags=_normalize_tags(audio.tags.items()) if audio.tags else {},
        warnings=(),
    )


def read_metadata(path: Path) -> AudioMetadata:
    """Read stream properties and tags without decoding audio.

    The container comes from ``sniff_container``. FLAC, WAV, and MP4 are parsed
    with mutagen; CAF, AIFF and the WAV integer/float distinction use
    ``soundfile.info`` (AIFF tags still come from mutagen). Raises ``UnsupportedFormatError`` for non-ALAC CAF/MP4
    and for unsupported bit depths, and ``DecodeError`` when the headers cannot
    be parsed. Stream values are the metadata parser's claims; reconciliation
    against decoder output happens when the audio is opened.
    """
    path = Path(path)
    container = sniff_container(path)
    size = path.stat().st_size
    if container == Container.FLAC:
        return _read_flac(path, size)
    if container == Container.WAV:
        return _read_wav(path, size)
    if container == Container.CAF:
        return _read_caf(path, size)
    if container == Container.AIFF:
        return _read_aiff(path, size)
    return _read_mp4(path, size)


# ---------------------------------------------------------------------------
# Decoding
# ---------------------------------------------------------------------------

_INT32_BITS = 32


def _decode_soundfile(path: Path, meta: AudioMetadata) -> tuple[np.ndarray, int]:
    """Decode ``path`` with libsndfile.

    Returns ``(samples, sample_rate)`` where ``samples`` has shape
    ``(frames, channels)``. Integer audio is int32 and still left-aligned (the
    libsndfile convention); float audio is float64. Raises ``DecodeError`` on
    any libsndfile error and when fewer frames are decoded than the file header
    declares (truncated output).
    """
    dtype = "float64" if meta.sample_format == SampleFormat.FLOAT else "int32"
    try:
        with sf.SoundFile(str(path)) as fh:
            declared_frames = fh.frames
            sample_rate = fh.samplerate
            data = fh.read(dtype=dtype, always_2d=True)
    except (sf.LibsndfileError, RuntimeError) as exc:
        raise DecodeError(path, str(exc)) from exc
    if data.shape[0] < declared_frames:
        raise DecodeError(
            path,
            f"truncated audio data: decoded {data.shape[0]} of {declared_frames} frames",
        )
    return data, sample_rate


def _ffmpeg_decode(path: Path, channels: int) -> np.ndarray:
    """Decode the first audio stream of ``path`` through ``ffmpeg``.

    Returns a left-aligned int32 array of shape ``(frames, channels)`` (ffmpeg
    ``s32le`` output). The Native_Scale shift is applied by ``open_audio``, the
    same as for libsndfile output, so it must not be applied here.

    Raises ``DecoderUnavailableError`` when ``ffmpeg`` is not on ``PATH``
    (checked before any work) and ``DecodeError`` when ffmpeg exits non-zero or
    its output is not a whole number of ``channels``-wide s32 frames. The path is
    a list element and never goes through a shell.
    """
    if shutil.which("ffmpeg") is None:
        raise DecoderUnavailableError(
            f"ffmpeg is required to decode {path} but was not found on PATH"
        )
    if channels < 1:
        raise DecodeError(path, f"invalid channel count {channels}")

    cmd = [
        "ffmpeg", "-v", "error", "-nostdin",
        "-i", str(path),
        "-map", "0:a:0",
        "-f", "s32le", "-acodec", "pcm_s32le",
        "-",
    ]  # fmt: skip
    try:
        proc = subprocess.run(cmd, capture_output=True, check=False)
    except OSError as exc:  # e.g. ffmpeg vanished or is not executable
        raise DecodeError(path, f"failed to run ffmpeg: {exc}") from exc

    stderr = proc.stderr.decode("utf-8", errors="replace").strip()
    if proc.returncode != 0:
        raise DecodeError(
            path, f"ffmpeg exited with status {proc.returncode}: {stderr}"
        )
    frame_bytes = 4 * channels
    if len(proc.stdout) % frame_bytes != 0:
        raise DecodeError(
            path,
            f"ffmpeg output length {len(proc.stdout)} bytes is not a multiple of "
            f"{frame_bytes} (4 bytes x {channels} channels): {stderr}",
        )
    # frombuffer on bytes is read-only; copy so the in-place shift works.
    flat = np.frombuffer(proc.stdout, dtype="<i4").astype(np.int32, copy=True)
    return flat.reshape(-1, channels)


def _to_native_scale(left_aligned: np.ndarray, bits: int) -> np.ndarray:
    """Arithmetic right-shift left-aligned int32 samples to Native_Scale.

    libsndfile and ffmpeg both left-align N-bit integers in an int32 with zero
    low bits, so the shift is exact. The shift happens in place.
    """
    shift = _INT32_BITS - bits
    if shift:
        np.right_shift(left_aligned, shift, out=left_aligned)
    return left_aligned


def _reconcile_metadata(
    meta: AudioMetadata,
    *,
    sample_rate: int | None,
    channels: int,
    frames: int,
) -> AudioMetadata:
    """Prefer decoder values over the metadata parser's.

    ``sample_rate`` is ``None`` when the decoder does not report one (ffmpeg raw
    output). Each disagreement appends a warning to ``warnings``; ``duration_s``
    is recomputed from the decoder's frame count and rate. Returns ``meta``
    unchanged when everything agrees.
    """
    warnings: list[str] = []
    if sample_rate is not None and sample_rate != meta.sample_rate:
        warnings.append(
            f"sample rate mismatch: metadata says {meta.sample_rate} Hz, "
            f"decoder says {sample_rate} Hz; using decoder value"
        )
    else:
        sample_rate = meta.sample_rate
    if channels != meta.channels:
        warnings.append(
            f"channel count mismatch: metadata says {meta.channels}, "
            f"decoder says {channels}; using decoder value"
        )
    if frames != meta.frames:
        warnings.append(
            f"frame count mismatch: metadata says {meta.frames}, "
            f"decoder says {frames}; using decoder value"
        )
    if not warnings:
        return meta
    return replace(
        meta,
        sample_rate=sample_rate,
        channels=channels,
        frames=frames,
        duration_s=frames / sample_rate if sample_rate else 0.0,
        warnings=meta.warnings + tuple(warnings),
    )


def open_audio(path: Path) -> DecodedAudio:
    """Decode ``path`` bit-exactly into a ``DecodedAudio``.

    Integer PCM, FLAC and ALAC come back as Native_Scale int32 of shape
    ``(frames, channels)``; float WAV comes back as float64. Decoder values for
    sample rate, channels, and frames override the metadata parser's, with a
    warning recorded on disagreement.

    Raises ``UnsupportedFormatError`` (unknown container, unsupported codec or
    bit depth), ``DecodeError`` (decoder failure or truncated data), and
    ``DecoderUnavailableError`` (ALAC in MP4, or multichannel 24-bit ALAC in CAF,
    without ffmpeg).
    """
    path = Path(path)
    container = sniff_container(path)
    meta = read_metadata(path)

    # Design decision D3 (with the D17 deviation): ALAC in MP4 always decodes
    # through ffmpeg because libsndfile cannot open MP4. Multichannel 24-bit ALAC
    # in CAF also goes through ffmpeg: libsndfile 1.2.2 decodes it incorrectly
    # (for ALAC_24 stereo, channel 1 is garbage). CAF ALAC_16 of any channel count
    # and mono ALAC_24 are exact in libsndfile and stay on the soundfile path.
    use_ffmpeg = container == Container.MP4 or (
        container == Container.CAF
        and meta.codec == Codec.ALAC
        and meta.bits_per_sample == 24
        and meta.channels >= 2
    )
    if use_ffmpeg:
        # read_metadata has already required codec ALAC. ffmpeg reports no
        # sample rate for raw output.
        samples = _ffmpeg_decode(path, meta.channels)
        sample_rate: int | None = None
    else:
        samples, sample_rate = _decode_soundfile(path, meta)

    if meta.sample_format == SampleFormat.INT:
        if meta.bits_per_sample is None:
            raise DecodeError(path, "integer audio without a declared bit depth")
        samples = _to_native_scale(samples, meta.bits_per_sample)

    meta = _reconcile_metadata(
        meta,
        sample_rate=sample_rate,
        channels=samples.shape[1],
        frames=samples.shape[0],
    )
    return DecodedAudio(samples=samples, metadata=meta)
