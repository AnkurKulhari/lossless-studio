"""Tests for ``backend.dsp.models``."""

from __future__ import annotations

import numpy as np
from hypothesis import given
from hypothesis import strategies as st

from backend.dsp.models import DecodedAudio
from backend.tests.strategies import native_int_arrays


@given(
    st.sampled_from([8, 16, 24, 32]).flatmap(
        lambda b: st.tuples(st.just(b), native_int_arrays(b, channels=st.sampled_from([1, 2])))
    )
)
def test_float_view_scaling(case: tuple[int, np.ndarray]) -> None:
    """Feature: dsp-analysis-engine, Property 3: Float view scaling

    For any integer DecodedAudio with bit depth b, every element of
    ``float_samples`` equals ``samples / 2**(b-1)`` and lies in [-1, 1).

    **Validates: Requirements 2.6**
    """
    bits, samples = case
    audio = DecodedAudio.from_pcm(samples, 44100, bits)
    result = audio.float_samples

    assert result.dtype == np.float32
    assert result.shape == samples.shape

    exact = samples.astype(np.float64) / 2.0 ** (bits - 1)
    if bits <= 24:
        # Every integer up to 24 bits is exactly representable in float32, so the
        # view is exact and the strict [-1, 1) bound holds.
        np.testing.assert_array_equal(result, exact)
        assert result.min() >= -1.0
        assert result.max() < 1.0
    else:
        # A 32-bit integer has more than float32's 24 significand bits, so the
        # view is rounded (design D6). float32 rounds 2**31 - 1 up to 2**31, which
        # maps to exactly 1.0, so the upper bound is inclusive here.
        np.testing.assert_array_equal(result, exact.astype(np.float32))
        assert result.min() >= -1.0
        assert result.max() <= 1.0
