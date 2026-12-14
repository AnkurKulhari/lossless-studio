# Requirements Document

## Introduction

This document states the behavior of the lossless audio analysis engine in `backend/dsp/`, derived from the approved design. The engine decodes FLAC, WAV, and ALAC files bit-exactly, verifies FLAC MD5 checksums, detects zero-padded bit depth, measures loudness and dynamics, detects lossy-to-lossless transcodes, and produces spectrogram data for Canvas rendering. The engine has no HTTP or database dependencies. A `pytest` + `hypothesis` suite verifies it with synthetic signals.

## Glossary

- **Reader**: The `backend.dsp.reader` module that identifies containers, decodes audio, and reads metadata.
- **Integrity_Checker**: The `backend.dsp.integrity` functions that verify FLAC MD5 signatures.
- **Bit_Depth_Analyzer**: The `backend.dsp.integrity.analyze_bit_depth` function.
- **Loudness_Analyzer**: The `backend.dsp.loudness` module.
- **Transcode_Detector**: The `backend.dsp.transcode` module.
- **Spectrogram_Generator**: The `backend.dsp.spectrogram` module.
- **Analysis_Engine**: The `backend.dsp.engine` module and the `backend.dsp` package as a whole.
- **Test_Suite**: The `pytest` + `hypothesis` tests in `backend/tests/`.
- **Container**: The file wrapper format, one of FLAC, WAV (including RF64 and BW64), CAF, or MP4.
- **ALAC**: Apple Lossless Audio Codec.
- **Container_Bit_Depth**: The bits per sample declared by the file.
- **Native_Scale**: Integer sample representation in which a b-bit sample holds values in `[-2^(b-1), 2^(b-1) - 1]`.
- **Float_View**: A float32 array equal to Native_Scale samples divided by `2^(b-1)`, or the decoded float samples for float files.
- **Stored_MD5**: The 16-byte MD5 signature in a FLAC STREAMINFO block.
- **Computed_MD5**: The MD5 digest of decoded samples, interleaved, signed, little-endian, each packed into `ceil(b/8)` bytes.
- **Padded_Bits**: The number of trailing zero bits shared by every sample in every channel.
- **Effective_Bit_Depth**: Container_Bit_Depth minus Padded_Bits.
- **LUFS**: Loudness Units relative to Full Scale, per ITU-R BS.1770-4.
- **LRA**: Loudness Range in LU, per EBU Tech 3342.
- **True_Peak**: The maximum absolute value of the oversampled signal, in dBTP.
- **Sample_Peak**: The maximum absolute value of the Float_View, in dBFS.
- **DR_Score**: The TT DR Meter dynamic range value.
- **Full_Scale_Sample**: An integer sample at or beyond `(2^(e-1) - 1) * 2^p` or at or below `-2^(e-1) * 2^p`, where e is the Effective_Bit_Depth and p is Padded_Bits; or a float sample with absolute value at least 1.0.
- **Clip_Event**: A run of at least `min_run_length` consecutive Full_Scale_Samples in one channel.
- **Segment**: A non-overlapping window of `4096 + 15 * 2048` samples, holding 16 Hann-windowed 4096-point STFT frames with a 2048-sample hop.
- **Cliff**: A frequency in a Segment's smoothed spectrum where the median level of the 1.5 kHz band below exceeds the median level of the 1.5 kHz band above by at least 25 dB, with a 100 Hz guard on each side.
- **Antialias_Limit**: `min(20 900 Hz, 0.95 * Nyquist)`.
- **Lossy_Evidence**: A Segment whose Cliff frequency is below the Antialias_Limit.
- **Agreement**: The number of Lossy_Evidence Segments whose Cliff lies within 300 Hz of the median Lossy_Evidence Cliff, divided by the number of analyzed Segments.
- **Verdict**: One of `AUTHENTIC_LOSSLESS`, `SUSPECTED_TRANSCODE`, `LOSSY_SOURCE`, or `INCONCLUSIVE`.
- **Spectrogram_Data**: The dBFS matrix with frequency and time edge arrays produced by the Spectrogram_Generator.

## Requirements

### Requirement 1: Container Identification

**User Story:** As a collector, I want files identified by their content, so that mislabeled files are still analyzed correctly or rejected clearly.

#### Acceptance Criteria

1. WHEN a file's first four bytes are `fLaC`, THE Reader SHALL identify the Container as FLAC.
2. WHEN a file begins with an ID3v2 tag, THE Reader SHALL skip the ID3v2 tag before identifying the Container.
3. WHEN a file begins with `RIFF`, `RF64`, or `BW64` and contains `WAVE` at byte offset 8, THE Reader SHALL identify the Container as WAV.
4. WHEN a file begins with `caff`, THE Reader SHALL identify the Container as CAF.
5. WHEN a file contains `ftyp` at byte offset 4, THE Reader SHALL identify the Container as MP4.
6. IF a file matches no known Container signature, THEN THE Reader SHALL raise `UnsupportedFormatError`.
7. IF a CAF or MP4 Container holds a codec other than ALAC, THEN THE Reader SHALL raise `UnsupportedFormatError`.

### Requirement 2: Bit-Exact Decoding

**User Story:** As a collector, I want audio decoded without any alteration, so that every analysis reflects the exact stored samples.

#### Acceptance Criteria

1. WHEN an integer PCM file is decoded, THE Reader SHALL return Native_Scale int32 samples equal to the encoded sample values.
2. THE Reader SHALL return decoded samples as a two-dimensional array shaped (frames, channels).
3. WHEN a WAV file with IEEE float samples is decoded, THE Reader SHALL return float64 samples equal to the stored values.
4. WHEN an ALAC file in an MP4 Container is decoded, THE Reader SHALL decode it through an `ffmpeg` subprocess invoked without a shell.
5. IF an ALAC file in an MP4 Container is decoded and `ffmpeg` is not on the PATH, THEN THE Reader SHALL raise `DecoderUnavailableError`.
6. THE Reader SHALL provide a Float_View of decoded integer samples equal to the Native_Scale samples divided by `2^(b-1)`, where b is the Container_Bit_Depth.
7. IF the decoder reports an error or returns truncated output, THEN THE Reader SHALL raise `DecodeError` containing the file path and the decoder message.
8. IF a FLAC file declares a Container_Bit_Depth other than 8, 16, or 24, THEN THE Reader SHALL raise `UnsupportedFormatError`.
9. IF a WAV file declares an integer Container_Bit_Depth other than 8, 16, 24, or 32, THEN THE Reader SHALL raise `UnsupportedFormatError`.
10. IF an ALAC file declares a Container_Bit_Depth other than 16 or 24, THEN THE Reader SHALL raise `UnsupportedFormatError`.

### Requirement 3: Metadata

**User Story:** As a collector, I want stream properties and tags reported, so that I can see what each file claims to contain.

#### Acceptance Criteria

1. WHEN a file is opened, THE Reader SHALL report the Container, codec, sample rate, channel count, Container_Bit_Depth, frame count, and duration in seconds.
2. WHEN a FLAC file with a non-zero Stored_MD5 is opened, THE Reader SHALL report the Stored_MD5 as 16 bytes.
3. WHEN a FLAC file whose Stored_MD5 is all zeros is opened, THE Reader SHALL report the Stored_MD5 as absent.
4. WHEN a file contains tags, THE Reader SHALL report the tags as a mapping from lowercase keys to sequences of string values.
5. IF the metadata parser and the decoder disagree on sample rate, channel count, or frame count, THEN THE Reader SHALL use the decoder values and record a warning describing the disagreement.

### Requirement 4: FLAC MD5 Verification

**User Story:** As a collector, I want the embedded FLAC checksum verified, so that I know whether the decoded audio matches what the encoder stored.

#### Acceptance Criteria

1. WHEN a FLAC file is checked, THE Integrity_Checker SHALL compute the Computed_MD5 from the decoded samples.
2. WHEN the Computed_MD5 equals the Stored_MD5, THE Integrity_Checker SHALL report status `MATCH`.
3. WHEN the Computed_MD5 differs from the Stored_MD5, THE Integrity_Checker SHALL report status `MISMATCH`.
4. WHEN a FLAC file has no Stored_MD5, THE Integrity_Checker SHALL report status `NOT_PRESENT`.
5. WHEN a non-FLAC file is checked, THE Integrity_Checker SHALL report status `NOT_APPLICABLE`.
6. WHEN a FLAC file is checked, THE Integrity_Checker SHALL report the Stored_MD5 and Computed_MD5 as lowercase hexadecimal strings, with absent values reported as absent.

### Requirement 5: Zero-Padded Bit Depth Detection

**User Story:** As a collector, I want to know the true active bit depth, so that 16-bit audio sold as 24-bit is exposed.

#### Acceptance Criteria

1. WHEN integer PCM audio is analyzed, THE Bit_Depth_Analyzer SHALL compute Padded_Bits across every sample in every channel.
2. WHEN integer PCM audio is analyzed, THE Bit_Depth_Analyzer SHALL report the Effective_Bit_Depth.
3. WHEN Padded_Bits is greater than zero, THE Bit_Depth_Analyzer SHALL report the audio as zero-padded.
4. WHEN Padded_Bits is zero, THE Bit_Depth_Analyzer SHALL report the audio as not zero-padded.
5. IF every sample is zero, THEN THE Bit_Depth_Analyzer SHALL report status `SILENT` with the Effective_Bit_Depth absent.
6. WHEN float audio is analyzed, THE Bit_Depth_Analyzer SHALL report status `NOT_APPLICABLE`.

### Requirement 6: Integrated Loudness and Loudness Range

**User Story:** As a collector, I want standard loudness figures, so that I can compare masters across releases.

#### Acceptance Criteria

1. WHEN audio with at most 5 channels and at least 0.4 s duration is analyzed, THE Loudness_Analyzer SHALL report integrated loudness in LUFS as computed by `pyloudnorm` per ITU-R BS.1770-4.
2. IF the audio is shorter than 0.4 s, has more than 5 channels, or has every block removed by gating, THEN THE Loudness_Analyzer SHALL report integrated loudness as absent.
3. WHEN audio with at most 5 channels and at least 3 s duration is analyzed, THE Loudness_Analyzer SHALL report LRA as the 95th minus the 10th percentile of K-weighted 3 s short-term loudness values taken every 0.1 s, after removing values at or below −70 LUFS and values at or below 20 LU under the mean of the remaining values.
4. IF the audio is shorter than 3 s, has more than 5 channels, or has no short-term value left after gating, THEN THE Loudness_Analyzer SHALL report LRA as absent.

### Requirement 7: True Peak and Sample Peak

**User Story:** As a collector, I want true peak levels, so that I can spot inter-sample overs that sample peaks miss.

#### Acceptance Criteria

1. THE Loudness_Analyzer SHALL report Sample_Peak as `20 * log10` of the largest absolute Float_View value.
2. THE Loudness_Analyzer SHALL compute True_Peak by oversampling 4× for sample rates below 88.2 kHz, 2× for sample rates from 88.2 kHz to below 176.4 kHz, and 1× for sample rates of 176.4 kHz and above.
3. THE Loudness_Analyzer SHALL report a True_Peak greater than or equal to the Sample_Peak.
4. IF every sample is zero, THEN THE Loudness_Analyzer SHALL report True_Peak and Sample_Peak as absent.

### Requirement 8: Dynamic Range Score and Crest Factor

**User Story:** As a collector, I want a DR score comparable to common DR meters, so that I can judge how compressed a master is.

#### Acceptance Criteria

1. THE Loudness_Analyzer SHALL compute a per-channel DR value as `20 * log10(P / R)`, where blocks are 3 s long, each block's RMS is `sqrt(2 * mean(x^2))`, R is the quadratic mean of the RMS values of the loudest 20% of blocks (at least one block), and P is the second-largest block peak (the largest when only one block exists).
2. THE Loudness_Analyzer SHALL report the DR_Score as the per-channel DR values of non-silent channels averaged and rounded to the nearest integer.
3. WHEN the audio contains at least one full 3 s block, THE Loudness_Analyzer SHALL exclude the trailing partial block from the DR computation.
4. WHEN the audio is shorter than 3 s, THE Loudness_Analyzer SHALL treat the whole channel as one block.
5. IF every channel is silent, THEN THE Loudness_Analyzer SHALL report the DR_Score as absent.
6. THE Loudness_Analyzer SHALL report the crest factor as `20 * log10` of Sample_Peak amplitude divided by RMS over all channels, reported as absent for silent audio.

### Requirement 9: Clipping Detection

**User Story:** As a collector, I want clipped passages counted, so that I can identify masters with hard clipping.

#### Acceptance Criteria

1. THE Loudness_Analyzer SHALL classify each sample as a Full_Scale_Sample using the Effective_Bit_Depth and Padded_Bits supplied by the Analysis_Engine.
2. THE Loudness_Analyzer SHALL identify Clip_Events using a `min_run_length` that defaults to 3.
3. THE Loudness_Analyzer SHALL report the clipped sample count as the total length of all Clip_Events across channels.
4. THE Loudness_Analyzer SHALL report the number of Clip_Events across channels.
5. THE Loudness_Analyzer SHALL report the longest run of consecutive Full_Scale_Samples in any channel, or zero when none exist.
6. IF `min_run_length` is less than 1, THEN THE Loudness_Analyzer SHALL raise `ValueError`.

### Requirement 10: Transcode Segment Selection

**User Story:** As a collector, I want transcode analysis to sample the loudest parts of a track, so that quiet intros do not cause false results.

#### Acceptance Criteria

1. THE Transcode_Detector SHALL divide the audio into non-overlapping Segments.
2. THE Transcode_Detector SHALL analyze up to 8 Segments with the highest RMS level among Segments whose RMS level is at least −50 dBFS.
3. IF fewer than 5 Segments qualify, THEN THE Transcode_Detector SHALL report Verdict `INCONCLUSIVE` with confidence 0 and the cutoff absent.

### Requirement 11: Cutoff Detection

**User Story:** As a collector, I want the frequency where content stops reported, so that I can see the band limit a lossy encoder left behind.

#### Acceptance Criteria

1. THE Transcode_Detector SHALL compute each Segment's spectrum as the mean power over its STFT frames and channels, converted to dB and smoothed with a 9-bin moving average.
2. THE Transcode_Detector SHALL report a Segment's Cliff as the frequency between 11 kHz and 600 Hz below Nyquist with the largest band-level drop, provided the drop is at least 25 dB and the 90th percentile level from that frequency plus 100 Hz up to Nyquist is no more than 6 dB above the median level of the band above.
3. WHEN at least one Lossy_Evidence Segment exists, THE Transcode_Detector SHALL compute the track cutoff as the median Cliff frequency of the Lossy_Evidence Segments.

### Requirement 12: Transcode Verdict

**User Story:** As a collector, I want a clear verdict with a confidence score, so that I can decide which files to replace.

#### Acceptance Criteria

1. WHEN Agreement is below 0.6, THE Transcode_Detector SHALL report Verdict `AUTHENTIC_LOSSLESS` with the cutoff absent and confidence `1 − Agreement`.
2. WHEN Agreement is at least 0.8 and the track cutoff is at most 19 500 Hz, THE Transcode_Detector SHALL report Verdict `LOSSY_SOURCE`.
3. WHEN Agreement is at least 0.6 and the conditions for `LOSSY_SOURCE` are not met, THE Transcode_Detector SHALL report Verdict `SUSPECTED_TRANSCODE`.
4. WHEN the Verdict is `LOSSY_SOURCE` or `SUSPECTED_TRANSCODE`, THE Transcode_Detector SHALL report confidence as Agreement multiplied by the median drop of agreeing Segments divided by 50 dB, clamped to [0, 1].
5. THE Transcode_Detector SHALL report confidence and Agreement within [0, 1].
6. THE Transcode_Detector SHALL report the Nyquist frequency and, for each analyzed Segment, its start time, RMS level, Cliff frequency, and drop.

### Requirement 13: Spectrogram Data

**User Story:** As a frontend developer, I want a compact dBFS matrix, so that the Canvas can draw a spectrogram without processing raw audio.

#### Acceptance Criteria

1. THE Spectrogram_Generator SHALL compute an STFT with an `n_fft`-point Hann window (default 4096) and an `n_fft / 2` hop, scaled so that a full-scale sine centered on a bin reads 0 dBFS.
2. THE Spectrogram_Generator SHALL combine channels by averaging power.
3. WHEN the STFT has more frames than `max_time_bins` (default 1024), THE Spectrogram_Generator SHALL group contiguous frames into `max_time_bins` columns using the maximum value.
4. WHEN the STFT has more frequency bins than `max_freq_bins` (default 512), THE Spectrogram_Generator SHALL group contiguous bins into `max_freq_bins` rows using the maximum value.
5. THE Spectrogram_Generator SHALL clamp every value to the range from `floor_db` (default −120) to 0 dBFS.
6. THE Spectrogram_Generator SHALL order rows from lowest to highest frequency and report frequency edges and time edges for every row and column.
7. THE Spectrogram_Generator SHALL provide a uint8 conversion that maps `floor_db` to 0 and 0 dBFS to 255 linearly.
8. WHEN the audio is shorter than `n_fft` samples, THE Spectrogram_Generator SHALL zero-pad it to one frame.
9. IF `n_fft` is not a power of two of at least 256, `max_time_bins` or `max_freq_bins` is less than 1, or `floor_db` is not negative, THEN THE Spectrogram_Generator SHALL raise `ValueError`.

### Requirement 14: Analysis Engine and Serialization

**User Story:** As a backend developer, I want one entry point with JSON-safe results, so that the API layer can expose analyses without extra conversion logic.

#### Acceptance Criteria

1. WHEN a file is analyzed, THE Analysis_Engine SHALL decode the file once and run integrity, loudness, and transcode analysis on the decoded audio.
2. WHEN a file is analyzed, THE Analysis_Engine SHALL pass the Padded_Bits from bit-depth analysis to clipping detection.
3. THE Analysis_Engine SHALL produce report dictionaries that serialize with `json.dumps(..., allow_nan=False)`, with enums as strings and bytes as lowercase hexadecimal.
4. WHERE spectrogram output is requested, THE Analysis_Engine SHALL include Spectrogram_Data in the report.
5. THE Analysis_Engine SHALL import without loading `fastapi`, `starlette`, `httpx`, or `requests`.
6. THE Analysis_Engine SHALL raise exceptions only for decoding failures and invalid arguments, reporting undefined measurements as absent.

### Requirement 15: Synthetic Signal Test Suite

**User Story:** As a maintainer, I want property-based tests on synthetic audio, so that DSP accuracy is checked against known ground truth.

#### Acceptance Criteria

1. THE Test_Suite SHALL provide generators for sine tones, white noise, brick-wall low-passed noise, TPDF-dithered quantization, and zero-padded integer buffers.
2. THE Test_Suite SHALL write synthetic signals to temporary WAV, FLAC, and CAF-ALAC files for decoding tests.
3. THE Test_Suite SHALL run each property-based test for at least 100 Hypothesis examples.
4. WHERE `ffmpeg` is not on the PATH, THE Test_Suite SHALL skip tests that need ALAC in an MP4 Container.
