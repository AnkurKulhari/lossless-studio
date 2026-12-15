# Implementation Plan: DSP Analysis Engine

## Overview

Build `backend/dsp/` in Python 3.11+ bottom-up: project scaffolding and test helpers, then shared models and the reader, then the four analyzers (integrity, loudness, transcode, spectrogram), then the `engine.py` façade. Each analyzer is tested with in-memory synthetic audio built through `DecodedAudio.from_pcm`, so the analyzer tracks can proceed in parallel once the reader checkpoint passes. Every correctness property in the design maps to exactly one Hypothesis test running at least 100 examples.

## Tasks

- [x] 1. Set up project scaffolding and test infrastructure
  - [x] 1.1 Create project configuration and package skeleton
    - Create root `pyproject.toml` declaring Python ≥ 3.11, runtime dependencies `numpy`, `scipy`, `soundfile`, `mutagen`, `pyloudnorm`, and dev dependencies `pytest`, `hypothesis`
    - Configure `[tool.pytest.ini_options]` with `testpaths = ["backend/tests"]` and `pythonpath = ["."]`
    - Create `backend/__init__.py`, `backend/dsp/__init__.py`, and `backend/tests/__init__.py`
    - _Requirements: 14.5_
  - [x] 1.2 Implement the exception hierarchy in `backend/dsp/errors.py`
    - Define `DspError`, `UnsupportedFormatError`, `DecodeError(path, message)` with both values stored as attributes and in `str()`, and `DecoderUnavailableError`
    - _Requirements: 1.6, 2.5, 2.7_
  - [x] 1.3 Create Hypothesis configuration and synthetic signal helpers
    - In `backend/tests/conftest.py`, register and load a `default` profile with `max_examples=100`, `deadline=None`, `suppress_health_check=[HealthCheck.too_slow]`, plus a `ci` profile selectable by `HYPOTHESIS_PROFILE`
    - In `backend/tests/signals.py`, implement `sine`, `white_noise`, `brickwall_lowpass` (FFT zeroing above cutoff), `quantize` (TPDF dither to native ints), `zero_pad`, `write_pcm` (left-align to int32 and write WAV/FLAC/CAF-ALAC via soundfile), and `patch_flac_md5` (overwrite bytes 26–41)
    - In `backend/tests/strategies.py`, add Hypothesis strategies for sample rates, bit depths per container, channel counts, and bounded native-int arrays
    - _Requirements: 15.1, 15.2, 15.3_

- [x] 2. Implement shared models and the audio reader
  - [x] 2.1 Implement `backend/dsp/models.py`
    - Define `Container`, `Codec`, `SampleFormat` as `StrEnum`
    - Define frozen `AudioMetadata` with `to_dict()` (enums to strings, bytes to lowercase hex, `Path` to `str`, tuples to lists)
    - Define frozen `DecodedAudio` with a `float_samples` `cached_property` returning float32 `samples / 2**(bits-1)` for INT and `samples.astype(float32)` for FLOAT
    - Implement `DecodedAudio.from_pcm` that promotes 1-D input to one channel, validates the value range for the bit depth, and builds matching metadata
    - _Requirements: 2.2, 2.6, 14.3_
  - [x] 2.2 Write property test for the float view
    - **Property 3: Float view scaling**
    - In `backend/tests/test_models.py`, generate native-int arrays for bit depths 8/16/24/32 and assert `float_samples == samples / 2**(b-1)` and all values lie in `[-1, 1)`
    - **Validates: Requirements 2.6**
  - [x] 2.3 Implement container sniffing in `backend/dsp/reader.py`
    - Implement `sniff_container(path)` reading the first 64 bytes and matching `fLaC`, `RIFF`/`RF64`/`BW64` + `WAVE`, `caff`, and `ftyp` at offset 4
    - Skip a leading ID3v2 tag using the synchsafe size and footer flag, then sniff again
    - Raise `UnsupportedFormatError` for unmatched signatures
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6_
  - [x] 2.4 Implement metadata reading
    - Implement `read_metadata(path)` using `mutagen.File` for FLAC, WAV, and MP4 and `soundfile.info` for CAF and WAV subtype
    - Convert FLAC `md5_signature` to 16 big-endian bytes, or `None` when it is 0
    - Normalize tags to lowercase keys with tuples of strings
    - Require codec `alac` for MP4 and an `ALAC_*` subtype for CAF, else raise `UnsupportedFormatError`
    - Enforce supported bit depths: FLAC 8/16/24, WAV integer 8/16/24/32, ALAC 16/24
    - _Requirements: 1.7, 2.8, 2.9, 2.10, 3.1, 3.2, 3.3, 3.4_
  - [x] 2.5 Implement soundfile decoding in `open_audio`
    - Read integer PCM with `dtype="int32", always_2d=True` and arithmetic right-shift by `32 - bits` to Native_Scale
    - Read FLOAT/DOUBLE WAV with `dtype="float64", always_2d=True`
    - Wrap libsndfile errors in `DecodeError(path, message)`
    - Add a reconciliation helper that keeps decoder values for sample rate, channels, and frames and records a warning on disagreement with mutagen
    - _Requirements: 2.1, 2.2, 2.3, 2.7, 3.5_
  - [x] 2.6 Implement the ffmpeg decode path for ALAC in MP4
    - Raise `DecoderUnavailableError` when `shutil.which("ffmpeg")` returns `None`
    - Run `ffmpeg -v error -nostdin -i <path> -map 0:a:0 -f s32le -acodec pcm_s32le -` via `subprocess.run` with a list argument and no shell
    - Raise `DecodeError` on non-zero exit or when the output length is not a multiple of `4 × channels`; reshape and shift to Native_Scale
    - _Requirements: 2.4, 2.5, 2.7_
  - [x] 2.7 Write property test for integer PCM decode round trip
    - **Property 1: Integer PCM decode round trip**
    - In `backend/tests/test_reader.py`, generate arrays with 1–2 channels and container-valid bit depths, write WAV/FLAC/CAF-ALAC to a `tempfile.TemporaryDirectory()`, decode with `open_audio`, and assert identical values, int32 dtype, and (frames, channels) shape
    - **Validates: Requirements 2.1, 2.2**
  - [x] 2.8 Write property test for float WAV decode round trip
    - **Property 2: Float WAV decode round trip**
    - Generate finite float32 arrays, write as FLOAT WAV, and assert decoded float64 values are exactly equal
    - **Validates: Requirements 2.3**
  - [x] 2.9 Write example and edge-case tests for the reader
    - Magic signature fixtures for every container, ID3-prefixed FLAC, and garbage bytes
    - CAF holding PCM rejected; patched 20-bit FLAC, hand-built 20-bit WAV, and CAF `ALAC_20` rejected
    - Truncated FLAC raises `DecodeError` with the path; monkeypatched missing ffmpeg raises `DecoderUnavailableError`
    - Metadata fields for each container, patched and all-zero MD5 read-back, lowercase tag keys, and the reconciliation warning
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 2.5, 2.7, 2.8, 2.9, 2.10, 3.1, 3.2, 3.3, 3.4, 3.5_
  - [ ]* 2.10 Write integration test for ALAC in MP4
    - Generate an `.m4a` ALAC file from known PCM with ffmpeg, decode with `open_audio`, and assert bit-exact samples
    - Mark with `pytest.mark.skipif(shutil.which("ffmpeg") is None)`
    - _Requirements: 2.4, 15.4_

- [x] 3. Checkpoint - Reader complete
  - Run `pytest backend/tests/test_models.py backend/tests/test_reader.py` and ensure all tests pass. Ask the user if questions arise.

- [x] 4. Implement integrity analysis
  - [x] 4.1 Implement MD5 computation and verification in `backend/dsp/integrity.py`
    - Define `Md5Status` and frozen `Md5Result`
    - Implement chunked `compute_pcm_md5` packing interleaved little-endian samples into `ceil(bits/8)` bytes from the `<i4` byte view
    - Implement `verify_flac_md5` returning `NOT_APPLICABLE` for non-FLAC, `NOT_PRESENT` when no Stored_MD5 exists, else `MATCH` or `MISMATCH`, with lowercase hex strings
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6_
  - [x] 4.2 Implement bit-depth analysis and the integrity report
    - Define `BitDepthStatus`, frozen `BitDepthResult`, and `IntegrityReport` with `to_dict()`
    - Implement `analyze_bit_depth` with a chunked `bitwise_or` reduction over the uint32 bit pattern and the trailing-zero count `(acc & -acc).bit_length() - 1`
    - Return `SILENT` for all-zero input and `NOT_APPLICABLE` for float audio
    - Implement `check_integrity` combining both results
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6_
  - [x] 4.3 Write property test for MD5 packing
    - **Property 4: MD5 packing matches the FLAC reference layout**
    - In `backend/tests/test_integrity.py`, compare `compute_pcm_md5` against a pure-Python packer using `int.to_bytes(ceil(b/8), "little", signed=True)` for b ∈ {8, 16, 24}
    - **Validates: Requirements 4.1**
  - [x] 4.4 Write property test for MD5 verification status
    - **Property 5: MD5 verification status**
    - Write FLAC files, patch the reference digest and assert `MATCH`, then patch a different non-zero digest and assert `MISMATCH`
    - **Validates: Requirements 4.2, 4.3**
  - [x] 4.5 Write property test for effective bit depth
    - **Property 6: Effective bit depth detection**
    - Generate depth b, padding p ∈ [0, b−1], and samples that are multiples of 2^p with at least one odd multiple; assert `padded_bits`, `effective_bits`, and `is_zero_padded`
    - **Validates: Requirements 5.1, 5.2, 5.3, 5.4**
  - [x] 4.6 Write example and edge-case tests for integrity
    - All-zero MD5 → `NOT_PRESENT`; WAV → `NOT_APPLICABLE`; hex strings are 32 lowercase characters
    - All-zero samples → `SILENT`; float audio → `NOT_APPLICABLE`
    - 16-bit audio zero-padded into a 24-bit FLAC file reports effective depth 16
    - _Requirements: 4.4, 4.5, 4.6, 5.5, 5.6_

- [x] 5. Implement loudness, peak, dynamics, and clipping analysis
  - [x] 5.1 Implement report types, integrated loudness, and peaks in `backend/dsp/loudness.py`
    - Define frozen `ClippingReport` and `LoudnessReport` with `to_dict()`
    - Implement `integrated_loudness` with `pyloudnorm.Meter(rate)` on float64, returning `None` for < 0.4 s, > 5 channels, or non-finite results
    - Implement `true_peak` returning sample peak and chunked `resample_poly` true peak (4×/2×/1× by rate, 64-sample margins), reported as `max(sample_peak, oversampled_peak)`, `None` for silence
    - _Requirements: 6.1, 6.2, 7.1, 7.2, 7.3, 7.4_
  - [x] 5.2 Implement K-weighting and loudness range
    - Implement `k_weight` with the libebur128 high-shelf and high-pass biquad parameters via `scipy.signal.sosfilt` in float64
    - Implement `loudness_range` with channel weights 1/1/1/1.41/1.41, 3 s windows every 0.1 s via cumulative sums, −70 LUFS absolute gate, −20 LU relative gate, and the 95th − 10th percentile
    - Return `None` for < 3 s, > 5 channels, or no values left after gating
    - _Requirements: 6.3, 6.4_
  - [x] 5.3 Implement DR score and crest factor
    - Implement `dr_score` per channel with 3 s blocks, `sqrt(2·mean(x²))` RMS, top-20% quadratic mean (at least one block), and second-largest block peak
    - Drop the trailing partial block when a full block exists; treat audio shorter than 3 s as one block
    - Average non-silent channels and round; return `None` when every channel is silent
    - Implement `crest_factor`, returning `None` for silence
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6_
  - [x] 5.4 Implement clipping detection
    - Implement `count_clipping(audio, padded_bits, min_run_length=3)` with full-scale thresholds from Effective_Bit_Depth and Padded_Bits for INT and `|x| ≥ 1.0` for FLOAT
    - Compute per-channel runs from the diff of a padded int8 mask and aggregate clipped samples, clip events, and longest run
    - Raise `ValueError` when `min_run_length < 1`
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5, 9.6_
  - [x] 5.5 Implement `analyze_loudness`
    - Combine integrated loudness, LRA, peaks, DR, crest factor, and clipping into one `LoudnessReport`, forwarding `padded_bits` and `min_run_length`
    - _Requirements: 9.1, 14.6_
  - [x] 5.6 Write property test for loudness gain shift
    - **Property 7: Loudness gain shift**
    - In `backend/tests/test_loudness.py`, generate 4–8 s noise above −50 LUFS and gains in [−20, 0] dB; assert integrated shifts by g ± 0.05 LU and LRA changes by ≤ 0.1 LU
    - **Validates: Requirements 6.1, 6.3**
  - [x] 5.7 Write property test for K-weighting agreement with pyloudnorm
    - **Property 8: K-weighting agrees with pyloudnorm**
    - Compare the ungated mean of in-house K-weighted power against `pyloudnorm` integrated loudness for stationary noise at 44.1 and 48 kHz within 0.1 LU
    - **Validates: Requirements 6.3**
  - [x] 5.8 Write property test for two-level loudness range
    - **Property 9: Two-level loudness range**
    - Generate 997 Hz sine level pairs differing by d ∈ [2, 15] dB, each held 10 s; assert LRA = d ± 1 LU
    - **Validates: Requirements 6.3**
  - [x] 5.9 Write property test for true peak bounds
    - **Property 10: True peak bounds**
    - Assert `true_peak_dbtp ≥ sample_peak_dbfs` for arbitrary non-silent signals, and for sines in [100 Hz, 0.4·fs] with random phase and amplitude A ≤ 0.9 assert true peak within 0.5 dB of `20·log10(A)`
    - **Validates: Requirements 7.2, 7.3**
  - [x] 5.10 Write property test for DR gain invariance
    - **Property 11: DR score gain invariance**
    - Generate 6–12 s non-silent signals and non-clipping gains; assert each per-channel DR value changes by less than 0.01 dB
    - **Validates: Requirements 8.1, 8.2**
  - [x] 5.11 Write property test for clipping run counting
    - **Property 12: Clipping run counting**
    - Inject separated full-scale runs of random length and sign into non-clipping integer signals with random padding p; assert clipped samples, clip events, and longest run
    - **Validates: Requirements 9.1, 9.2, 9.3, 9.4, 9.5**
  - [x] 5.12 Write example and edge-case tests for loudness
    - 997 Hz mono sine integrated = `20·log10(A) − 3.01` ± 0.1 LU; EBU Tech 3342 case 1 LRA = 10 ± 1 LU
    - 0.3 s clip, 6-channel audio, silence, and 2.5 s clip produce the expected `None` fields
    - fs/4 sine at 45° phase at 44.1, 96, and 192 kHz; sample peak of a known amplitude
    - Full-scale sine DR 0; one silent stereo channel; trailing partial block peak ignored; 1 s single block; silence DR and crest factor `None`; sine crest factor 3.01 dB
    - `min_run_length=0` raises `ValueError`
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 7.1, 7.2, 7.4, 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 9.6_

- [x] 6. Implement transcode detection
  - [x] 6.1 Implement configuration, report types, and segment selection in `backend/dsp/transcode.py`
    - Define `Verdict`, frozen `TranscodeConfig` with the design defaults, `SegmentResult`, and `TranscodeReport` with `to_dict()`
    - Split audio into non-overlapping segments of `n_fft + (frames_per_segment − 1)·hop` samples and select up to 8 by RMS among those at or above −50 dBFS
    - Return `INCONCLUSIVE` with confidence 0 and no cutoff when fewer than 5 qualify
    - _Requirements: 10.1, 10.2, 10.3_
  - [x] 6.2 Implement segment spectra and cliff detection
    - Compute Hann-windowed 4096-point power spectra averaged over frames and channels, convert to dB, and smooth with a 9-bin moving average
    - Implement vectorized `find_cliff` over [11 kHz, Nyquist − 600 Hz] with 1.5 kHz bands, 100 Hz guards, the 25 dB drop threshold, and the 6 dB tail flatness check
    - _Requirements: 11.1, 11.2_
  - [x] 6.3 Implement cutoff aggregation, verdict, and confidence
    - Classify Lossy_Evidence below the Antialias_Limit, compute the median cutoff and Agreement with ±300 Hz tolerance
    - Map to `AUTHENTIC_LOSSLESS`, `LOSSY_SOURCE`, or `SUSPECTED_TRANSCODE` per the thresholds, compute confidence, and clamp to [0, 1]
    - Populate Nyquist and per-segment details
    - _Requirements: 11.3, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6_
  - [x] 6.4 Write property test for full-band authenticity
    - **Property 13: Full-band content is authentic**
    - In `backend/tests/test_transcode.py`, generate 6–10 s white noise at 44.1/48 kHz, RMS in [−30, −10] dBFS, quantized to 16/24 bits; assert `AUTHENTIC_LOSSLESS` and `cutoff_hz is None`
    - **Validates: Requirements 11.1, 11.2, 12.1**
  - [x] 6.5 Write property test for strong band limits
    - **Property 14: Strong band limit is a lossy source**
    - Brick-wall low-pass noise at fc ∈ [12, 19.2] kHz, quantize to 16 bits; assert `LOSSY_SOURCE` and `|cutoff_hz − fc| ≤ 300`
    - **Validates: Requirements 11.2, 11.3, 12.2**
  - [x] 6.6 Write property test for weak band limits
    - **Property 15: Weak band limit is a suspected transcode**
    - Brick-wall low-pass 44.1 kHz noise at fc ∈ [19.8, 20.6] kHz; assert `SUSPECTED_TRANSCODE` and `|cutoff_hz − fc| ≤ 300`
    - **Validates: Requirements 11.3, 12.3**
  - [x] 6.7 Write property test for quiet-intro robustness
    - **Property 16: Quiet intro does not change the verdict**
    - Prepend 2–10 s of the same content attenuated below −60 dBFS RMS to Property 13 and 14 signals; assert the verdict is unchanged
    - **Validates: Requirements 10.2**
  - [x] 6.8 Write property test for transcode report invariants
    - **Property 17: Transcode report invariants**
    - Over noise, low-passed noise, tones, silence, and mixtures, assert ranges, segment count, distinct segment offsets, segment RMS ≥ −50 dBFS, Nyquist value, cutoff/verdict consistency, `INCONCLUSIVE` iff < 5 segments, and the recomputed confidence formula
    - **Validates: Requirements 10.1, 10.2, 10.3, 12.1, 12.4, 12.5, 12.6**
  - [x] 6.9 Write example and edge-case tests for transcode detection
    - Silence and a 1 s clip → `INCONCLUSIVE` with confidence 0
    - 20 kHz tone over full-band noise → verdict is not `LOSSY_SOURCE`
    - 16 kHz low-passed noise (128 kbps MP3 simulation) → `LOSSY_SOURCE` near 16 kHz
    - _Requirements: 10.3, 12.1, 12.2_

- [x] 7. Implement spectrogram generation
  - [x] 7.1 Implement `compute_spectrogram` in `backend/dsp/spectrogram.py`
    - Validate `n_fft` (power of two ≥ 256), `max_time_bins ≥ 1`, `max_freq_bins ≥ 1`, and `floor_db < 0`, raising `ValueError` otherwise
    - Zero-pad audio shorter than `n_fft`; compute Hann STFT with `n_fft/2` hop scaled by `2/sum(w)`; average power over channels
    - Max-pool contiguous frames into columns and contiguous bins into rows in batches; convert to dB and clamp to `[floor_db, 0]`
    - Compute strictly increasing frequency and time edge arrays with row 0 at the lowest frequency
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.8, 13.9_
  - [x] 7.2 Implement `SpectrogramData.to_uint8` and `to_dict`
    - Map `floor_db` → 0 and 0 dBFS → 255 linearly with rounding
    - Serialize shape, edges, floor, sample rate, `n_fft`, and base64 of the row-major uint8 bytes
    - _Requirements: 13.7, 14.3_
  - [x] 7.3 Write property test for spectrogram shape and range
    - **Property 18: Spectrogram shape and range**
    - In `backend/tests/test_spectrogram.py`, generate signal lengths (including shorter than `n_fft`), channel counts, `n_fft` ∈ {256, …, 8192}, and bin limits; assert shape, finite values in `[floor_db, 0]`, and edge array lengths and ordering
    - **Validates: Requirements 13.3, 13.4, 13.5, 13.6, 13.8**
  - [x] 7.4 Write property test for channel combination
    - **Property 19: Spectrogram channel combination**
    - Assert stereo [x, x] equals mono x, and swapping channels of a stereo signal leaves the matrix unchanged
    - **Validates: Requirements 13.2**
  - [x] 7.5 Write property test for tone localization
    - **Property 20: Spectrogram tone localization**
    - Generate sines in [200 Hz, 0.9·Nyquist] with amplitude in [0.01, 1.0]; assert the max row in every column is within one FFT bin of the tone and its level is in [20·log10(A) − 1.5, 20·log10(A) + 0.1] dB
    - **Validates: Requirements 13.1**
  - [x] 7.6 Write property test for uint8 quantization
    - **Property 21: uint8 quantization is monotone with fixed endpoints**
    - Assert `to_uint8` is non-decreasing in `db`, maps `floor_db` to 0 and 0 dBFS to 255
    - **Validates: Requirements 13.7**
  - [x] 7.7 Write example and edge-case tests for the spectrogram
    - 20 kHz tone over full-band noise: the row containing 20 kHz holds the column maximum
    - Invalid `n_fft` values (100, 4095, 128), zero bin limits, and non-negative `floor_db` raise `ValueError`
    - _Requirements: 13.1, 13.9_

- [x] 8. Checkpoint - Analyzers complete
  - Run `pytest backend/tests` and ensure all tests pass. Ask the user if questions arise.

- [x] 9. Implement the analysis engine
  - [x] 9.1 Implement `backend/dsp/engine.py` and package exports
    - Define frozen `AnalysisReport` with `to_dict()` that converts any NaN or ±inf to `None`
    - Implement `analyze_audio` running `check_integrity`, then `analyze_loudness` with the reported `padded_bits`, then `detect_transcode`, and `compute_spectrogram` when `include_spectrogram=True`
    - Implement `analyze_file` calling `open_audio` once and delegating to `analyze_audio`
    - Export the public API from `backend/dsp/__init__.py` without importing any HTTP framework
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 14.5, 14.6_
  - [x] 9.2 Write property test for engine robustness and serialization
    - **Property 22: Analyses never raise and serialize to strict JSON**
    - In `backend/tests/test_engine.py`, generate silence, sub-second clips, 6-channel audio, integer audio, and float audio beyond ±1.0; assert `analyze_audio(..., include_spectrogram=True)` does not raise and `json.dumps(report.to_dict(), allow_nan=False)` succeeds
    - **Validates: Requirements 14.3, 14.6**
  - [x] 9.3 Write integration and smoke tests for the engine
    - `analyze_file` on WAV, FLAC, and CAF-ALAC fixtures returns populated reports, with `open_audio` called once (spy)
    - Full-scale 16-bit runs zero-padded into a 24-bit FLAC are counted as clipping
    - `include_spectrogram` on and off
    - A subprocess imports `backend.dsp` and asserts `fastapi`, `starlette`, `httpx`, and `requests` are absent from `sys.modules`
    - Assert the loaded Hypothesis profile has `max_examples >= 100`
    - _Requirements: 14.1, 14.2, 14.4, 14.5, 15.3_

- [x] 10. Final checkpoint - Full suite passes
  - Run `pytest backend/tests` and ensure all tests pass. Ask the user if questions arise.

## Notes

- Task 2.10 is optional because it needs `ffmpeg`, which is not installed on this machine. It skips automatically when `ffmpeg` is missing.
- Property tests use `tempfile.TemporaryDirectory()` inside the test body when they write files, so each Hypothesis example gets a fresh directory.
- Each property test carries the docstring tag `Feature: dsp-analysis-engine, Property N: <title>`.
- Analyzer tests build audio with `DecodedAudio.from_pcm`, so tasks 4–7 depend only on the reader checkpoint.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "1.3"] },
    { "id": 2, "tasks": ["2.1"] },
    { "id": 3, "tasks": ["2.2", "2.3"] },
    { "id": 4, "tasks": ["2.4"] },
    { "id": 5, "tasks": ["2.5"] },
    { "id": 6, "tasks": ["2.6", "2.7"] },
    { "id": 7, "tasks": ["2.8"] },
    { "id": 8, "tasks": ["2.9"] },
    { "id": 9, "tasks": ["2.10"] },
    { "id": 10, "tasks": ["3"] },
    { "id": 11, "tasks": ["4.1", "5.1", "6.1", "7.1"] },
    { "id": 12, "tasks": ["4.2", "5.2", "6.2", "7.2"] },
    { "id": 13, "tasks": ["4.3", "5.3", "6.3", "7.3"] },
    { "id": 14, "tasks": ["4.4", "5.4", "6.4", "7.4"] },
    { "id": 15, "tasks": ["4.5", "5.5", "6.5", "7.5"] },
    { "id": 16, "tasks": ["4.6", "5.6", "6.6", "7.6"] },
    { "id": 17, "tasks": ["5.7", "6.7", "7.7"] },
    { "id": 18, "tasks": ["5.8", "6.8"] },
    { "id": 19, "tasks": ["5.9", "6.9"] },
    { "id": 20, "tasks": ["5.10"] },
    { "id": 21, "tasks": ["5.11"] },
    { "id": 22, "tasks": ["5.12"] },
    { "id": 23, "tasks": ["8"] },
    { "id": 24, "tasks": ["9.1"] },
    { "id": 25, "tasks": ["9.2"] },
    { "id": 26, "tasks": ["9.3"] },
    { "id": 27, "tasks": ["10"] }
  ]
}
```
