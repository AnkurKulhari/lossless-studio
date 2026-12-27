"""Small peak envelopes for the seek bar. Decode in blocks outside playback."""
from functools import lru_cache
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Lock

import numpy as np
import soundfile as sf

_decode = Lock()


def _peaks(path: Path) -> list[int]:
    with sf.SoundFile(path) as audio:
        if audio.frames <= 0:
            raise ValueError("empty audio stream")
        # Keep each read bounded even for a long, high-rate album rip.
        edges = np.linspace(0, audio.frames, min(256, audio.frames) + 1, dtype=np.int64)
        peaks = []
        for length in np.diff(edges):
            peak = 0.0
            while length:
                block = audio.read(min(int(length), 32768), dtype="float32", always_2d=True)
                if not len(block):
                    raise ValueError("truncated audio stream")
                peak = max(peak, float(np.max(np.abs(block))))
                length -= len(block)
            peaks.append(round(255 * min(1.0, peak)))
        return peaks


@lru_cache(maxsize=96)
def _cached(path: Path, mtime_ns: int, size: int) -> list[int]:
    if path.suffix.lower() not in {".m4a", ".mp4"}:
        return _peaks(path)
    # libsndfile cannot open MP4. Keep temporary PCM out of scanned folders.
    with TemporaryDirectory(prefix=".lossless-wave-") as folder:
        wav = Path(folder) / ".audio.wav"
        command = (["/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16", str(path), str(wav)]
                   if sys.platform == "darwin" else
                   ["ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-vn", str(wav)])
        subprocess.run(command, capture_output=True, check=True, timeout=60)
        return _peaks(wav)


def waveform(path: Path) -> list[int]:
    # Both player surfaces can request the same file simultaneously.
    with _decode:
        stat = path.stat()
        return _cached(path, stat.st_mtime_ns, stat.st_size)
