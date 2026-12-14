"""Hypothesis strategies for the DSP test suite."""

from __future__ import annotations

import numpy as np
from hypothesis import strategies as st
from hypothesis.extra.numpy import arrays

# Bit depths each container supports (see design decision D4 and ALAC support).
BIT_DEPTHS_BY_CONTAINER: dict[str, tuple[int, ...]] = {
    "WAV": (8, 16, 24, 32),
    "FLAC": (8, 16, 24),
    "CAF": (16, 24),
}

sample_rates: st.SearchStrategy[int] = st.sampled_from(
    [8000, 22050, 32000, 44100, 48000, 88200, 96000, 176400, 192000]
)

channel_counts: st.SearchStrategy[int] = st.sampled_from([1, 2])

containers: st.SearchStrategy[str] = st.sampled_from(sorted(BIT_DEPTHS_BY_CONTAINER))


def bit_depths(container: str) -> st.SearchStrategy[int]:
    """Bit depths valid for ``container`` ("WAV", "FLAC" or "CAF")."""
    return st.sampled_from(BIT_DEPTHS_BY_CONTAINER[container])


def native_int_arrays(
    bits: int | st.SearchStrategy[int],
    channels: int | st.SearchStrategy[int] = 1,
    min_frames: int = 1,
    max_frames: int = 512,
) -> st.SearchStrategy[np.ndarray]:
    """int32 arrays of shape ``(frames, channels)`` with values in the signed ``bits`` range."""

    @st.composite
    def build(draw: st.DrawFn) -> np.ndarray:
        b = draw(bits) if isinstance(bits, st.SearchStrategy) else bits
        c = draw(channels) if isinstance(channels, st.SearchStrategy) else channels
        n = draw(st.integers(min_value=min_frames, max_value=max_frames))
        return draw(
            arrays(
                dtype=np.int32,
                shape=(n, c),
                elements=st.integers(-(2 ** (b - 1)), 2 ** (b - 1) - 1),
            )
        )

    return build()
