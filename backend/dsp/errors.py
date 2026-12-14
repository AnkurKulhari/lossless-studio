"""Exception hierarchy for the DSP analysis engine."""

from __future__ import annotations

from pathlib import Path


class DspError(Exception):
    """Base class for all errors raised by the DSP analysis engine."""


class UnsupportedFormatError(DspError):
    """Unknown container, non-ALAC codec in CAF/MP4, or unsupported bit depth."""


class DecodeError(DspError):
    """A decoder failed or returned truncated output.

    Carries the file path and the decoder message, both of which appear in ``str()``.
    """

    def __init__(self, path: Path, message: str) -> None:
        # Passing both values to Exception keeps the instance picklable.
        super().__init__(path, message)
        self.path = path
        self.message = message

    def __str__(self) -> str:
        return f"{self.path}: {self.message}"


class DecoderUnavailableError(DspError):
    """A required external decoder (ffmpeg) is not on PATH."""
