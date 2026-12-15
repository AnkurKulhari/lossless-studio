"""Lossless audio analysis engine.

Public API for decoding and analyzing FLAC, WAV, and ALAC files. This package
has no HTTP framework dependencies.
"""

from backend.dsp.engine import AnalysisReport, analyze_audio, analyze_file
from backend.dsp.errors import (
    DecodeError,
    DecoderUnavailableError,
    DspError,
    UnsupportedFormatError,
)
from backend.dsp.integrity import (
    BitDepthResult,
    BitDepthStatus,
    IntegrityReport,
    Md5Result,
    Md5Status,
    check_integrity,
)
from backend.dsp.loudness import ClippingReport, LoudnessReport, analyze_loudness
from backend.dsp.models import (
    AudioMetadata,
    Codec,
    Container,
    DecodedAudio,
    SampleFormat,
)
from backend.dsp.reader import open_audio, read_metadata, sniff_container
from backend.dsp.spectrogram import SpectrogramData, compute_spectrogram
from backend.dsp.transcode import (
    SegmentResult,
    TranscodeConfig,
    TranscodeReport,
    Verdict,
    detect_transcode,
)

__all__ = [
    "AnalysisReport",
    "AudioMetadata",
    "BitDepthResult",
    "BitDepthStatus",
    "ClippingReport",
    "Codec",
    "Container",
    "DecodeError",
    "DecodedAudio",
    "DecoderUnavailableError",
    "DspError",
    "IntegrityReport",
    "LoudnessReport",
    "Md5Result",
    "Md5Status",
    "SampleFormat",
    "SegmentResult",
    "SpectrogramData",
    "TranscodeConfig",
    "TranscodeReport",
    "UnsupportedFormatError",
    "Verdict",
    "analyze_audio",
    "analyze_file",
    "analyze_loudness",
    "check_integrity",
    "compute_spectrogram",
    "detect_transcode",
    "open_audio",
    "read_metadata",
    "sniff_container",
]
