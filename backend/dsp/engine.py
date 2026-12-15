"""Analysis engine: one entry point that runs every analyzer on decoded audio.

``analyze_file`` decodes a file once and delegates to ``analyze_audio``, which
runs integrity, loudness, and transcode analysis (and optionally the
spectrogram). The Padded_Bits found by bit-depth analysis feed clipping
detection so full scale is judged against the Effective_Bit_Depth.

Exceptions come only from decoding and invalid arguments; undefined
measurements are reported as ``None``. This module imports no HTTP framework.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from backend.dsp.integrity import IntegrityReport, check_integrity
from backend.dsp.loudness import LoudnessReport, analyze_loudness
from backend.dsp.models import AudioMetadata, DecodedAudio
from backend.dsp.reader import open_audio
from backend.dsp.spectrogram import SpectrogramData, compute_spectrogram
from backend.dsp.transcode import TranscodeConfig, TranscodeReport, detect_transcode


def _strict_json(value: Any) -> Any:
    """Recursively replace NaN and +/-inf with ``None`` and numpy scalars with Python ones."""
    if isinstance(value, dict):
        return {k: _strict_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_strict_json(v) for v in value]
    if isinstance(value, np.generic):
        value = value.item()
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    return value


@dataclass(frozen=True)
class AnalysisReport:
    metadata: AudioMetadata
    integrity: IntegrityReport
    loudness: LoudnessReport
    transcode: TranscodeReport
    spectrogram: SpectrogramData | None

    def to_dict(self) -> dict[str, Any]:
        """Strict-JSON-safe dict: serializes with ``json.dumps(..., allow_nan=False)``.

        Enums are strings, bytes are lowercase hex, and any NaN or +/-inf
        becomes ``None``. ``spectrogram`` is ``None`` when it was not requested.
        """
        return _strict_json(
            {
                "metadata": self.metadata.to_dict(),
                "integrity": self.integrity.to_dict(),
                "loudness": self.loudness.to_dict(),
                "transcode": self.transcode.to_dict(),
                "spectrogram": (
                    self.spectrogram.to_dict() if self.spectrogram is not None else None
                ),
            }
        )


def analyze_audio(
    audio: DecodedAudio,
    *,
    include_spectrogram: bool = False,
    transcode_config: TranscodeConfig = TranscodeConfig(),
    min_clip_run: int = 3,
) -> AnalysisReport:
    """Run all analyzers on already-decoded audio.

    Raises ``ValueError`` for invalid arguments such as ``min_clip_run < 1``.
    """
    integrity = check_integrity(audio)
    loudness = analyze_loudness(
        audio,
        padded_bits=integrity.bit_depth.padded_bits,
        min_run_length=min_clip_run,
    )
    transcode = detect_transcode(audio, transcode_config)
    spectrogram = compute_spectrogram(audio) if include_spectrogram else None
    return AnalysisReport(
        metadata=audio.metadata,
        integrity=integrity,
        loudness=loudness,
        transcode=transcode,
        spectrogram=spectrogram,
    )


def analyze_file(path: Path, **kwargs: Any) -> AnalysisReport:
    """Decode ``path`` once and analyze it; ``kwargs`` go to ``analyze_audio``."""
    audio = open_audio(Path(path))
    return analyze_audio(audio, **kwargs)
