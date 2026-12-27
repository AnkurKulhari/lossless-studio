"""Offline Core Audio tests. No device is started or reconfigured."""
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="macOS Core Audio")
root = Path(__file__).resolve().parents[1]


def compile_test(binary, *sources):
    subprocess.run([
        "clang", "-fobjc-arc", "-fblocks", "-Wall", "-Wextra", "-Werror",
        "-framework", "AppKit", "-framework", "Foundation", "-framework", "AudioToolbox", "-framework", "CoreAudio",
        *sources, "-o", binary,
    ], check=True)
    return binary


def test_exclusive_output_survives_default_reroute(tmp_path):
    binary = compile_test(tmp_path / "output", root / "tests/output.m")
    subprocess.run([binary], check=True)


@pytest.fixture(scope="module")
def renderer(tmp_path_factory):
    return compile_test(tmp_path_factory.mktemp("audio") / "render", root / "tests/render.m", root / "src/output.m")


@pytest.mark.parametrize("extension", ["wav", "flac", "caf", "m4a"])
@pytest.mark.parametrize("depth", [16, 24])
def test_exact_samples_across_seek_and_gapless_handoff(tmp_path, renderer, extension, depth):
    rng = np.random.default_rng(246)
    paths = []
    expected = []
    for i, frames in enumerate([140013, 5017]):
        samples = rng.integers(-(2**31), 2**31, (frames, 2), dtype=np.int32)
        path = tmp_path / f"{i}.{extension}"
        if extension in {"caf", "m4a"}:
            # libsndfile corrupts 24-bit stereo ALAC. Encode a known PCM file with macOS.
            wav = path.with_suffix(".wav")
            sf.write(wav, samples, 44100, subtype=f"PCM_{depth}")
            kind = "caff" if extension == "caf" else "m4af"
            subprocess.run(["afconvert", "-f", kind, "-d", "alac", wav, path], check=True)
        else:
            sf.write(path, samples, 44100, subtype=f"PCM_{depth}")
        paths.append(path)
        pcm = samples.view(np.uint8).reshape(frames, 2, 4)
        expected.append(pcm[137 if not i else 0:, :, 4 - depth // 8:].tobytes())
    actual = subprocess.check_output([renderer, str(depth), *paths])
    assert actual == b"".join(expected)
    # Built-in Mac outputs use Float32 on both sides of the Core Audio stream.
    floats = subprocess.check_output([renderer, f"f{depth}", *paths])
    pcm = np.frombuffer(floats, dtype="<f4").astype(np.float64) * 2**31
    assert np.all(pcm == pcm.astype("<i4"))
    unpacked = np.zeros((pcm.size, 4), dtype=np.uint8)
    unpacked[:, 4 - depth // 8:] = np.frombuffer(actual, np.uint8).reshape(-1, depth // 8)
    np.testing.assert_array_equal(pcm, unpacked.view("<i4").ravel())


def test_shared_gain_and_mixed_rates(tmp_path, renderer):
    a, b = tmp_path / "mono.flac", tmp_path / "stereo.wav"
    sf.write(a, np.full(44100, 0.5), 44100)
    sf.write(b, np.full((48000, 2), -0.25), 48000)
    actual = subprocess.check_output([renderer, "shared", a, b])
    pcm = np.frombuffer(actual, dtype=np.float32).reshape(-1, 2)
    assert abs(len(pcm) - 96000) < 5
    np.testing.assert_allclose(pcm[256:47744], 0.25, atol=1e-4)
    np.testing.assert_allclose(pcm[-48000:], -0.125)
