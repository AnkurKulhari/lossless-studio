# Design Document: DSP Analysis Engine

## Overview

This spec builds the pure-Python lossless audio analysis engine in `backend/dsp/`. Given a FLAC, WAV, or ALAC file on local disk, the engine decodes it bit-exactly and produces four analyses:

- **Integrity**: FLAC STREAMINFO MD5 verification and zero-padded bit-depth detection.
- **Loudness**: ITU-R BS.1770-4 integrated loudness, EBU Tech 3342 loudness range, true peak, DR score, crest factor, and clipping runs.
- **Transcode detection**: multi-segment 4096-point STFT cutoff analysis that classifies the file as authentic lossless or lossy-derived.
- **Spectrogram**: a downsampled dBFS time-frequency matrix sized for HTML5 Canvas rendering.

The package has no FastAPI, HTTP, or database dependencies. A later spec wraps it in `backend/api/`. A `pytest` + `hypothesis` suite in `backend/tests/` drives every analyzer with synthetic signals.

### Key Decisions

| # | Decision | Rationale | Alternatives considered |
|---|----------|-----------|-------------------------|
| D1 | Container detection by magic bytes, not file extension. | Extensions lie (`.flac` files that are WAV, `.m4a` holding AAC). | Extension mapping: simpler, wrong on mislabeled files. |
| D2 | Decode integer PCM through `soundfile` with `dtype="int32"`, then arithmetic right-shift by `32 - bits` to recover native-scale integers. | libsndfile left-aligns every integer format into int32, so the shift is exact and gives one code path for 8/16/24/32-bit. | Reading `int16` per format: needs a branch per depth and has no 24-bit dtype. |
| D3 | ALAC in CAF decodes through `soundfile`. ALAC in MP4/M4A decodes through an `ffmpeg` subprocess (`-f s32le`), because libsndfile cannot open MP4 containers. If `ffmpeg` is missing, the reader raises `DecoderUnavailableError`. | Most ALAC files in the wild are `.m4a`. ffmpeg's ALAC decoder is lossless and its s32 output uses the same left-aligned convention as D2. | Reject M4A entirely (loses the common ALAC case). PyAV (heavier binary dependency, same ffmpeg underneath). |
| D4 | FLAC bit depths limited to 8, 16, 24. WAV integer depths limited to 8, 16, 24, 32. Others raise `UnsupportedFormatError`. | libsndfile's int32 scaling for odd depths (12, 20-bit FLAC) is not guaranteed to be a pure `<< (32-bits)` shift, which would break MD5 and bit-depth exactness. | Support odd depths with per-depth verification: deferred until a real file needs it. |
| D5 | Decode the whole track into memory once per analysis. Analyzers share the `DecodedAudio` object and a cached float32 view. MD5 hashing and true-peak oversampling work in chunks to avoid extra full-size copies. | A 5-minute 44.1 kHz/16-bit stereo track is ~106 MB as int32 plus ~53 MB as float32. Shared decode keeps the code simple. Hi-res files cost more (5 min 96 kHz/24-bit stereo ≈ 230 MB + 115 MB). | Fully streaming analyzers: lower memory, but LRA, DR, and segment selection need random access, so complexity rises sharply. |
| D6 | float32 analysis view (`samples / 2**(bits-1)`). | Exact for all integers up to 24 bits; halves memory versus float64. 32-bit integer WAV loses low bits in the float view only, and integrity checks use the integer array. | float64: exact for 32-bit too, but doubles memory for a case that has no audible significance. |
| D7 | Integrated LUFS from `pyloudnorm`. LRA, true peak, DR, and clipping implemented in the engine with `numpy`/`scipy`. | `pyloudnorm` implements BS.1770-4 integrated loudness but provides no loudness range or true-peak measurement. (The steering note that says true peak comes from `pyloudnorm` cannot be met as written.) | Implement integrated loudness in-house too: duplicates a tested library. |
| D8 | LRA uses an in-house K-weighting filter with the libebur128 rate-independent biquad parameters. A test checks it against `pyloudnorm` on stationary signals. | Short-term loudness needs ungated K-weighted power, which `pyloudnorm` does not expose publicly. | Call `pyloudnorm`'s private `_filters`: breaks on library upgrades. |
| D9 | True peak via `scipy.signal.resample_poly` oversampling (4× below 88.2 kHz, 2× below 176.4 kHz, 1× above), reported as `max(sample_peak, oversampled_peak)`. | Meets the BS.1770-4 Annex 2 intent (oversampled rate ≥ 176.4 kHz). Taking the max guarantees true peak never reads below sample peak. | Hard-code the Annex 2 48-tap filter table: marginal accuracy gain. |
| D10 | DR score follows the published TT DR Meter algorithm (3 s blocks, √2-scaled RMS, top 20% blocks, second-highest peak). | It is the de-facto "DR score" users compare against foobar2000/TT DR Meter readings. | Plain crest factor: also reported, but not what users mean by "DR". |
| D11 | Transcode verdict adds `INCONCLUSIVE` to the three requested verdicts. | Silent, very quiet, or very short files cannot supply 5 high-energy segments. Returning `AUTHENTIC_LOSSLESS` for them would be a false claim. | Force one of three verdicts with confidence 0: misleading in the UI. |
| D12 | `LOSSY_SOURCE` = consistent hard cutoff at ≤ 19.5 kHz in ≥ 80% of segments. `SUSPECTED_TRANSCODE` = consistent cutoff that is weaker evidence: 19.5–20.9 kHz (320 kbps MP3/AAC range, also reachable by mastering low-pass filters) or 60–80% segment agreement. | Separates "almost certainly lossy" from "probably lossy, check by ear". | A single "transcode" flag: loses useful nuance. |
| D13 | Cliffs at or above `min(20.9 kHz, 0.95 × Nyquist)` are treated as anti-alias filtering, not lossy evidence. | CD masters have steep anti-alias filters near 21–22 kHz. Without this exemption every genuine 44.1 kHz file would be flagged. | Lower exemption (0.9 × Nyquist): would miss 320 kbps MP3 at 44.1 kHz. |
| D14 | Spectrogram uses max-pooling when downsampling in time and frequency, linear frequency axis, values clamped to `[floor_db, 0]`. | Max-pooling keeps narrow tones and short transients visible. Linear axis matches the tools users already use for cutoff inspection (Spek, Audacity linear view). | Mean-pooling: hides a lossy cutoff edge and single tones. Log axis: deferred to the frontend spec. |
| D15 | Reports are frozen dataclasses with `to_dict()` returning JSON-safe values (no NaN or ±inf; enums as strings; bytes as hex). Undefined measurements are `None`. | Keeps `dsp/` free of Pydantic while giving the API layer a direct mapping. | Pydantic models in `dsp/`: pulls API concerns into DSP. |
| D16 | Package imported as `backend.dsp`, with a root `pyproject.toml`. | One install for backend, API, and tests. | Separate `backend/pyproject.toml`: splits tooling for no gain at this size. |
| D17 | Amends D3: multichannel (≥ 2 channels) 24-bit ALAC in CAF decodes through `ffmpeg`, not `soundfile`. CAF ALAC_16 (any channel count) and mono ALAC_24 stay on `soundfile`. A missing `ffmpeg` raises `DecoderUnavailableError` for those files. | libsndfile 1.2.2 mis-decodes multichannel ALAC_24 in CAF (for 2 channels, channel 1 is garbage), which would break the bit-exact guarantee. ALAC_16 and mono ALAC_24 were verified exact. | Keep `soundfile` for all CAF and accept corrupt output: violates bit-exactness. Reject multichannel ALAC_24 CAF: loses valid files. |

## Architecture

```mermaid
flowchart LR
    F[Audio file on disk] --> R[reader.open_audio]
    R -->|magic bytes| S{Container}
    S -->|FLAC / WAV / CAF-ALAC, except multichannel ALAC_24| SF[soundfile int32 / float64]
    S -->|MP4-ALAC / multichannel ALAC_24 in CAF| FF[ffmpeg subprocess s32le]
    S -->|other| X[UnsupportedFormatError]
    R --> MG[mutagen metadata]
    SF --> DA[DecodedAudio]
    FF --> DA
    MG --> DA
    DA --> I[integrity.check_integrity]
    DA --> L[loudness.analyze_loudness]
    DA --> T[transcode.detect_transcode]
    DA --> SP[spectrogram.compute_spectrogram]
    I -->|padded_bits, effective_bits| L
    I --> E[engine.analyze_file → AnalysisReport]
    L --> E
    T --> E
    SP -.optional.-> E
```

### Module Layout

```
pyproject.toml                  # deps, pytest config, hypothesis profile
backend/
  __init__.py
  dsp/
    __init__.py                 # public exports
    errors.py                   # exception hierarchy
    models.py                   # Codec, Container, SampleFormat, AudioMetadata, DecodedAudio
    reader.py                   # sniffing, decoding, metadata
    integrity.py                # MD5 verification, bit-depth analysis
    loudness.py                 # LUFS, LRA, true peak, DR, crest factor, clipping
    transcode.py                # cutoff detection and verdict
    spectrogram.py              # downsampled dBFS matrix
    engine.py                   # analyze_file façade
  tests/
    conftest.py                 # hypothesis profile registration, tmp dirs
    signals.py                  # synthetic signal generators and file writers
    strategies.py               # hypothesis strategies
    test_reader.py
    test_integrity.py
    test_loudness.py
    test_transcode.py
    test_spectrogram.py
    test_engine.py
```

### Dependencies

Runtime: `numpy`, `scipy`, `soundfile` (bundles libsndfile ≥ 1.0.26, required for ALAC-in-CAF), `mutagen`, `pyloudnorm`. Optional system binary: `ffmpeg` on `PATH` for ALAC in MP4. Dev: `pytest`, `hypothesis`. Python 3.11+.

## Components and Interfaces

### errors.py

```python
class DspError(Exception): ...
class UnsupportedFormatError(DspError): ...      # unknown container, non-ALAC codec in CAF/MP4, unsupported bit depth
class DecodeError(DspError):                     # decoder failure; carries path and decoder message
    def __init__(self, path: Path, message: str): ...
class DecoderUnavailableError(DspError): ...     # ffmpeg needed but not on PATH
```

### models.py

```python
class Container(StrEnum): FLAC = "FLAC"; WAV = "WAV"; CAF = "CAF"; MP4 = "MP4"
class Codec(StrEnum):     FLAC = "FLAC"; PCM = "PCM"; ALAC = "ALAC"
class SampleFormat(StrEnum): INT = "INT"; FLOAT = "FLOAT"

@dataclass(frozen=True)
class AudioMetadata:
    path: Path | None
    container: Container
    codec: Codec
    sample_rate: int
    channels: int
    bits_per_sample: int | None        # container bit depth; None for float
    sample_format: SampleFormat
    frames: int
    duration_s: float
    file_size_bytes: int | None
    flac_md5: bytes | None             # 16 bytes; None when non-FLAC or stored as all zeros
    tags: Mapping[str, tuple[str, ...]]  # lowercase keys
    warnings: tuple[str, ...]

@dataclass(frozen=True)
class DecodedAudio:
    samples: np.ndarray                # (frames, channels); int32 native-scale for INT, float64 for FLOAT
    metadata: AudioMetadata

    @cached_property
    def float_samples(self) -> np.ndarray: ...   # float32 (frames, channels)
    @classmethod
    def from_pcm(cls, samples: np.ndarray, sample_rate: int, bits_per_sample: int | None,
                 codec: Codec = Codec.PCM, container: Container = Container.WAV) -> "DecodedAudio": ...
```

"Native-scale" means a 24-bit sample is stored in int32 with values in `[-2**23, 2**23 - 1]`, not left-aligned. `from_pcm` builds in-memory audio for tests and callers that already hold PCM; it validates shape (1-D input becomes one channel) and value range.

### reader.py

```python
def sniff_container(path: Path) -> Container
def read_metadata(path: Path) -> AudioMetadata
def open_audio(path: Path) -> DecodedAudio
```

**Container sniffing** reads the first 64 bytes. If they start with `ID3`, the reader skips the ID3v2 tag (10-byte header plus the 28-bit synchsafe size, plus 10 bytes if the footer flag is set) and sniffs again at that offset.

| Bytes | Container |
|-------|-----------|
| `fLaC` at offset 0 | FLAC |
| `RIFF`, `RF64`, or `BW64` at 0 and `WAVE` at 8 | WAV |
| `caff` at 0 | CAF |
| `ftyp` at 4 | MP4 |
| anything else | `UnsupportedFormatError` |

**Decoding**:

```
open_audio(path):
    container = sniff_container(path)
    meta = read_metadata(path)                       # mutagen + soundfile.info
    if container == MP4 or (container == CAF and meta.bits == 24 and meta.channels >= 2):  # D3, D17
        require meta.codec == ALAC else UnsupportedFormatError
        ints32 = _ffmpeg_decode(path, meta.channels)  # left-aligned int32
    else:
        info = soundfile.info(path)
        if container == CAF and info.subtype not startswith "ALAC_": UnsupportedFormatError
        if subtype in {FLOAT, DOUBLE}: data = soundfile.read(path, dtype="float64", always_2d=True)
        else: ints32 = soundfile.read(path, dtype="int32", always_2d=True)
    native = ints32 >> (32 - bits)                    # arithmetic shift, exact
    reconcile decoder vs mutagen (rate, channels, frames); decoder wins; record warnings
    return DecodedAudio(native, meta)
```

`soundfile` errors (`soundfile.LibsndfileError`, `RuntimeError`) become `DecodeError(path, message)`.

**ffmpeg path**: `subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-i", str(path), "-map", "0:a:0", "-f", "s32le", "-acodec", "pcm_s32le", "-"], capture_output=True, check=False)`. The path is passed as a list element, never through a shell. Non-zero exit or an output length that is not a multiple of `4 × channels` raises `DecodeError` with ffmpeg's stderr. `shutil.which("ffmpeg") is None` raises `DecoderUnavailableError` before any work.

**Metadata** comes from `mutagen.File(path)`:

- FLAC: `info.sample_rate`, `info.channels`, `info.bits_per_sample`, `info.total_samples`, `info.md5_signature` (an int; `0` means unset → `flac_md5=None`, else `md5_signature.to_bytes(16, "big")`).
- WAV: `mutagen.wave.WAVE` info for rate, channels, bits; `soundfile.info` subtype decides INT vs FLOAT.
- MP4: `info.codec == "alac"` required; `info.bits_per_sample`, `info.sample_rate`, `info.channels`.
- CAF: mutagen has no CAF parser, so metadata comes from `soundfile.info` (`ALAC_16`/`ALAC_20`/`ALAC_24`/`ALAC_32` → bits). Only `ALAC_16` and `ALAC_24` are accepted (D4).

Tags are normalized to `{key.lower(): tuple(str(v) for v in values)}`.

### integrity.py

```python
class Md5Status(StrEnum): MATCH; MISMATCH; NOT_PRESENT; NOT_APPLICABLE
class BitDepthStatus(StrEnum): OK; SILENT; NOT_APPLICABLE

@dataclass(frozen=True)
class Md5Result:
    status: Md5Status
    stored_md5_hex: str | None
    computed_md5_hex: str | None

@dataclass(frozen=True)
class BitDepthResult:
    status: BitDepthStatus
    container_bits: int | None
    effective_bits: int | None
    padded_bits: int                  # shared trailing zero bits; 0 when not applicable/silent
    is_zero_padded: bool

@dataclass(frozen=True)
class IntegrityReport:
    md5: Md5Result
    bit_depth: BitDepthResult

def compute_pcm_md5(samples: np.ndarray, bits_per_sample: int, chunk_frames: int = 1 << 16) -> bytes
def verify_flac_md5(audio: DecodedAudio) -> Md5Result
def analyze_bit_depth(audio: DecodedAudio) -> BitDepthResult
def check_integrity(audio: DecodedAudio) -> IntegrityReport
```

**MD5 packing** follows the FLAC format: interleaved samples, signed, little-endian, each in `ceil(bits/8)` bytes.

```
compute_pcm_md5(samples, bits):
    width = ceil(bits / 8)
    h = hashlib.md5()
    for chunk in row-chunks of samples (C-order → interleaved):
        le = chunk.astype("<i4", copy=False).view(np.uint8).reshape(-1, 4)
        h.update(le[:, :width].tobytes())    # low bytes of two's complement = sign-correct
    return h.digest()
```

`verify_flac_md5` returns `NOT_APPLICABLE` for non-FLAC codecs, `NOT_PRESENT` when `flac_md5 is None` (computed hash still reported), else `MATCH`/`MISMATCH` by byte comparison.

**Bit depth**:

```
analyze_bit_depth(audio):
    if sample_format == FLOAT: return NOT_APPLICABLE
    acc = bitwise_or.reduce(samples.ravel() viewed as uint32 bit pattern)   # chunked
    if acc == 0: return SILENT, effective_bits=None
    tz = trailing_zero_count(acc)          # (acc & -acc).bit_length() - 1
    effective = bits - tz
    return OK, effective, padded_bits=tz, is_zero_padded = tz > 0
```

ORing two's complement bit patterns is valid because `-x` has the same trailing-zero count as `x`.

### loudness.py

```python
@dataclass(frozen=True)
class ClippingReport:
    min_run_length: int
    clipped_samples: int       # total samples inside qualifying runs, all channels
    clip_events: int           # number of qualifying runs, all channels
    longest_run: int           # longest full-scale run of any length, any channel

@dataclass(frozen=True)
class LoudnessReport:
    integrated_lufs: float | None
    loudness_range_lu: float | None
    true_peak_dbtp: float | None
    sample_peak_dbfs: float | None
    dr_score: int | None
    dr_channels: tuple[float | None, ...]
    crest_factor_db: float | None
    clipping: ClippingReport

def integrated_loudness(audio: DecodedAudio) -> float | None
def k_weight(x: np.ndarray, sample_rate: int) -> np.ndarray
def loudness_range(audio: DecodedAudio) -> float | None
def true_peak(audio: DecodedAudio) -> tuple[float | None, float | None]   # (dbtp, sample_peak_dbfs)
def dr_score(audio: DecodedAudio) -> tuple[int | None, tuple[float | None, ...]]
def crest_factor(audio: DecodedAudio) -> float | None
def count_clipping(audio: DecodedAudio, padded_bits: int = 0, min_run_length: int = 3) -> ClippingReport
def analyze_loudness(audio: DecodedAudio, padded_bits: int = 0, min_run_length: int = 3) -> LoudnessReport
```

**Integrated loudness**: `pyloudnorm.Meter(rate).integrated_loudness(float_samples.astype(float64))`. Returns `None` when duration < 0.4 s, channels > 5, or the result is not finite (all blocks gated).

**K-weighting** (libebur128 parameters, bilinear-transformed for any sample rate):

```
Stage 1 high shelf: f0=1681.974450955533, G=3.999843853973347 dB, Q=0.7071752369554196
    K=tan(pi*f0/fs); Vh=10**(G/20); Vb=Vh**0.4996667741545416; a0=1+K/Q+K*K
    b=[(Vh+Vb*K/Q+K*K)/a0, 2*(K*K-Vh)/a0, (Vh-Vb*K/Q+K*K)/a0]
    a=[1, 2*(K*K-1)/a0, (1-K/Q+K*K)/a0]
Stage 2 high pass:  f0=38.13547087602444, Q=0.5003270373238773
    K=tan(pi*f0/fs); d=1+K/Q+K*K
    b=[1, -2, 1]; a=[1, 2*(K*K-1)/d, (1-K/Q+K*K)/d]
```

Applied with `scipy.signal.sosfilt` in float64, per channel.

**Loudness range** (EBU Tech 3342):

```
loudness_range(audio):
    if duration < 3.0 s: return None
    p[n] = Σ_c G_c * k_weight(x_c)[n]**2        # G = 1,1,1,1.41,1.41 for channels 0..4; channels>5 → None
    win = round(3.0*fs); hop = round(0.1*fs)
    z[k] = mean(p[k*hop : k*hop+win]) via cumulative sum, for all full windows
    L[k] = -0.691 + 10*log10(z[k])
    keep = L > -70
    if none kept: return None
    rel = -0.691 + 10*log10(mean(z[keep])) - 20
    keep &= L > rel
    return percentile(L[keep], 95) - percentile(L[keep], 10)   # numpy linear interpolation
```

**True peak**:

```
true_peak(audio):
    x = float_samples
    sp = max|x|; if sp == 0: return (None, None)
    factor = 4 if fs < 88200 else 2 if fs < 176400 else 1
    tp = sp
    if factor > 1:
        for each channel, for chunk [s, e) of 2**18 samples:
            seg = x[max(0, s-64) : min(N, e+64)]
            y = resample_poly(seg, factor, 1)
            take the output slice that maps to [s, e); tp = max(tp, max|slice|)
    return (20*log10(tp), 20*log10(sp))
```

**DR score** (TT DR Meter algorithm), per channel on float samples:

```
block = 3 * fs
blocks = full blocks; if no full block exists, the whole channel is one block
rms_i  = sqrt(2 * mean(x_block**2)); peak_i = max|x_block|
n_top  = max(1, floor(0.2 * n_blocks))
rms_top = sqrt(mean(sorted(rms_i, desc)[:n_top] ** 2))
peak2  = second-largest peak_i if n_blocks >= 2 else largest
dr_ch  = 20*log10(peak2 / rms_top)    # None when rms_top == 0 or peak2 == 0
dr_score = round(mean(non-None dr_ch))   # None if all channels silent
```

**Crest factor**: `20*log10(max|x| / sqrt(mean(x**2)))` over all channels and frames; `None` for silence.

**Clipping**:

```
count_clipping(audio, padded_bits, min_run_length):
    if min_run_length < 1: raise ValueError
    if INT: b = bits - padded_bits
            pos = (2**(b-1) - 1) << padded_bits; neg = -(2**(b-1)) << padded_bits
            mask = (samples >= pos) | (samples <= neg)
    else:   mask = abs(samples) >= 1.0
    per channel: run lengths of True via diff of padded int8 mask
    clipped_samples = Σ lengths ≥ min_run; clip_events = count of those; longest_run = max length (0 if none)
```

Using the effective bit depth matters: a 16-bit master in a 24-bit container peaks at `32767 << 8 = 8388352`, never at the 24-bit maximum `8388607`.

### transcode.py

```python
class Verdict(StrEnum): AUTHENTIC_LOSSLESS; SUSPECTED_TRANSCODE; LOSSY_SOURCE; INCONCLUSIVE

@dataclass(frozen=True)
class TranscodeConfig:
    n_fft: int = 4096
    hop: int = 2048
    frames_per_segment: int = 16
    max_segments: int = 8
    min_segments: int = 5
    min_segment_rms_dbfs: float = -50.0
    smoothing_bins: int = 9
    search_min_hz: float = 11_000.0
    search_margin_hz: float = 600.0      # search stops at Nyquist - margin
    band_hz: float = 1_500.0
    guard_hz: float = 100.0
    cliff_db: float = 25.0
    flatness_db: float = 6.0
    antialias_max_hz: float = 20_900.0
    antialias_nyquist_ratio: float = 0.95
    cutoff_tolerance_hz: float = 300.0
    suspect_agreement: float = 0.6
    lossy_agreement: float = 0.8
    lossy_max_hz: float = 19_500.0
    full_confidence_drop_db: float = 50.0

@dataclass(frozen=True)
class SegmentResult:
    start_s: float
    rms_dbfs: float
    cliff_hz: float | None
    drop_db: float | None

@dataclass(frozen=True)
class TranscodeReport:
    verdict: Verdict
    cutoff_hz: float | None
    confidence: float
    nyquist_hz: float
    agreement: float
    segments: tuple[SegmentResult, ...]

def detect_transcode(audio: DecodedAudio, config: TranscodeConfig = TranscodeConfig()) -> TranscodeReport
```

**Algorithm**:

```
detect_transcode(audio, cfg):
    x = float_samples; fs = rate; nyq = fs/2
    seg_len = n_fft + (frames_per_segment - 1) * hop        # 34 816 samples ≈ 0.79 s at 44.1 kHz
    candidates = non-overlapping [i*seg_len, (i+1)*seg_len) windows
    rms_db(c) = 20*log10(sqrt(mean(x[c]**2)) over all channels)
    chosen = top max_segments candidates by rms with rms_db >= min_segment_rms_dbfs
    if len(chosen) < min_segments: return INCONCLUSIVE, cutoff None, confidence 0.0

    for each chosen segment:
        frames = Hann-windowed frames (n_fft, hop) per channel → |rfft|**2
        S = 10*log10(mean power over frames and channels + 1e-30)
        S = moving average over smoothing_bins
        cliff_hz, drop_db = find_cliff(S, bin_hz = fs/n_fft)

    find_cliff(S):
        for f in bin centers in [search_min_hz, nyq - search_margin_hz]:
            lower = S[f - band_hz : f - guard_hz]; upper = S[f + guard_hz : min(f + band_hz, nyq)]
            drop(f) = median(lower) - median(upper)
        f* = argmax drop
        tail = S[f* + guard_hz : nyq]
        if drop(f*) >= cliff_db and percentile(tail, 90) <= median(upper(f*)) + flatness_db:
            return f*, drop(f*)
        return None, None

    exempt = min(antialias_max_hz, antialias_nyquist_ratio * nyq)
    evidence = [s for s in segments if s.cliff_hz is not None and s.cliff_hz < exempt]
    if no evidence: agreement = 0
    else:
        cutoff = median(s.cliff_hz for evidence)
        agreeing = [s for s in evidence if |s.cliff_hz - cutoff| <= cutoff_tolerance_hz]
        agreement = len(agreeing) / len(segments)
    if agreement < suspect_agreement:
        return AUTHENTIC_LOSSLESS, cutoff None, confidence = 1 - agreement
    strength = clamp(median(s.drop_db for agreeing) / full_confidence_drop_db, 0, 1)
    confidence = agreement * strength
    verdict = LOSSY_SOURCE if agreement >= lossy_agreement and cutoff <= lossy_max_hz else SUSPECTED_TRANSCODE
    return verdict, cutoff, confidence
```

The drop is computed for all candidate bins at once with sliding-window medians over a 2-D strided view, so each segment costs a few milliseconds.

Typical cutoffs this separates: 128 kbps MP3 ≈ 16 kHz, 192 kbps ≈ 18.5–19 kHz (`LOSSY_SOURCE`); 320 kbps MP3 and high-bitrate AAC ≈ 20–20.5 kHz (`SUSPECTED_TRANSCODE`); CD anti-alias filters ≥ 20.9 kHz (exempt).

### spectrogram.py

```python
@dataclass(frozen=True)
class SpectrogramData:
    db: np.ndarray               # float32 (freq_rows, time_cols); row 0 = lowest frequency
    freq_edges_hz: np.ndarray    # (freq_rows + 1,)
    time_edges_s: np.ndarray     # (time_cols + 1,)
    floor_db: float
    sample_rate: int
    n_fft: int

    def to_uint8(self) -> np.ndarray   # same shape, uint8: floor_db → 0, 0 dBFS → 255, linear, rounded
    def to_dict(self) -> dict          # shape, edges, floor, base64 of to_uint8() bytes (row-major)

def compute_spectrogram(audio: DecodedAudio, *, n_fft: int = 4096, max_time_bins: int = 1024,
                        max_freq_bins: int = 512, floor_db: float = -120.0) -> SpectrogramData
```

```
compute_spectrogram(audio, ...):
    validate: n_fft power of two and >= 256; max_time_bins >= 1; max_freq_bins >= 1; floor_db < 0 → else ValueError
    hop = n_fft // 2; w = hann(n_fft, sym=False); scale = 2 / sum(w)
    x = float_samples, zero-padded to at least n_fft frames
    n_frames = 1 + (N - n_fft) // hop
    col_groups = array_split(range(n_frames), min(n_frames, max_time_bins))
    row_groups = array_split(range(n_fft//2 + 1), min(n_fft//2 + 1, max_freq_bins))
    for batches of column groups:
        P = mean over channels of (scale * |rfft(w * frame)|)**2      # per frame
        col = max over frames in group
    rows: max over bins in each row group
    db = clip(10*log10(P + 1e-30), floor_db, 0).astype(float32)
    freq_edges = [first bin of each group, last group end] * fs/n_fft (bin-center convention: edge = (bin - 0.5)*fs/n_fft clipped to [0, nyq])
    time_edges = group start frame * hop / fs, final edge = (last frame * hop + n_fft) / fs
```

With the `2/sum(w)` scaling, a full-scale sine centered on a bin reads 0 dBFS; off-bin sines read up to 1.42 dB lower (Hann scalloping loss).

### engine.py

```python
@dataclass(frozen=True)
class AnalysisReport:
    metadata: AudioMetadata
    integrity: IntegrityReport
    loudness: LoudnessReport
    transcode: TranscodeReport
    spectrogram: SpectrogramData | None
    def to_dict(self) -> dict

def analyze_audio(audio: DecodedAudio, *, include_spectrogram: bool = False,
                  transcode_config: TranscodeConfig = TranscodeConfig(),
                  min_clip_run: int = 3) -> AnalysisReport
def analyze_file(path: Path, **kwargs) -> AnalysisReport     # open_audio + analyze_audio
```

`analyze_audio` runs `check_integrity` first and passes `bit_depth.padded_bits` into `analyze_loudness`, so clipping uses the effective full-scale value.

## Data Models

All report types are frozen dataclasses defined in the module that produces them. Every report and `AudioMetadata` implements `to_dict()`:

| Python value | `to_dict()` value |
|--------------|-------------------|
| `StrEnum` | its string value |
| `bytes` | lowercase hex string |
| `Path` | `str` |
| `float` NaN or ±inf | `None` (defensive; analyzers already return `None` for undefined values) |
| `tuple` | `list` |
| `np.ndarray` (spectrogram) | base64 string of uint8 bytes plus `shape` |

Units: frequencies in Hz, times in seconds, levels in dBFS/dBTP/LUFS/LU, confidence and agreement in `[0, 1]`.

## Error Handling

| Condition | Behavior |
|-----------|----------|
| Unknown magic bytes | `UnsupportedFormatError` |
| CAF or MP4 holding a non-ALAC codec (e.g. AAC) | `UnsupportedFormatError` |
| FLAC bits ∉ {8, 16, 24}; WAV int bits ∉ {8, 16, 24, 32}; ALAC bits ∉ {16, 24} | `UnsupportedFormatError` |
| libsndfile or ffmpeg failure, truncated output | `DecodeError(path, message)` |
| ALAC in MP4 with no `ffmpeg` | `DecoderUnavailableError` |
| mutagen and decoder disagree on rate/channels/frames | Decoder values used, message added to `metadata.warnings` |
| Signal too short, silent, or > 5 channels for a measurement | That field is `None`; other measurements still run |
| Too few high-energy segments for transcode analysis | `Verdict.INCONCLUSIVE`, `confidence = 0.0` |
| Invalid analyzer parameters (`min_run_length < 1`, bad `n_fft`) | `ValueError` |

Analyzers never raise for signal content. Only decoding and invalid arguments raise.

## Testing Strategy

### Tools and configuration

- `pytest` with `hypothesis`. `conftest.py` registers a `default` profile: `max_examples=100`, `deadline=None`, `suppress_health_check=[HealthCheck.too_slow]`. A `ci` profile can raise the count.
- Property tests that write files use `tempfile.TemporaryDirectory()` inside the test body, not the function-scoped `tmp_path` fixture, so each Hypothesis example gets a fresh directory.
- Tests needing `ffmpeg` are marked `@pytest.mark.skipif(shutil.which("ffmpeg") is None)`.
- Each property test carries a docstring tag: `Feature: dsp-analysis-engine, Property N: <title>`.

### Synthetic signal helpers (`tests/signals.py`)

| Helper | Purpose |
|--------|---------|
| `sine(freq, amp, seconds, fs, phase=0)` | Tones (997 Hz loudness reference, 20 kHz high tone, fs/4 true-peak probe) |
| `white_noise(seconds, fs, rms_dbfs, seed, channels)` | Full-band "authentic" content |
| `brickwall_lowpass(x, fs, cutoff_hz)` | FFT zeroing above cutoff; simulates a lossy encoder's band limit |
| `quantize(x, bits, dither="tpdf", seed)` | Float → native int with TPDF dither |
| `zero_pad(native, from_bits, to_bits)` | `native << (to_bits - from_bits)` |
| `write_pcm(path, native, bits, fs, fmt)` | Left-align to int32 and write WAV/FLAC/CAF-ALAC via soundfile |
| `patch_flac_md5(path, digest)` | Overwrite STREAMINFO MD5 at byte offset 26–41 |

### Example, edge-case, integration, and smoke tests

Criteria that are fixed cases, error paths, or external integrations get direct tests instead of properties.

| Test | Kind | Requirements |
|------|------|--------------|
| One fixture per magic signature (FLAC, RIFF/RF64/BW64 WAV, CAF, MP4 `ftyp` header) | Example | 1.1, 1.3, 1.4, 1.5 |
| FLAC with a prepended ID3v2 tag is identified as FLAC | Edge case | 1.2 |
| Garbage bytes raise `UnsupportedFormatError` | Edge case | 1.6 |
| CAF holding PCM (not ALAC) raises `UnsupportedFormatError` | Example | 1.7 |
| `.m4a` ALAC fixture generated by ffmpeg decodes to the source PCM (skipped without ffmpeg) | Integration | 2.4, 15.4 |
| `shutil.which` monkeypatched to `None` → `DecoderUnavailableError` | Example | 2.5 |
| Truncated FLAC raises `DecodeError` carrying the path | Edge case | 2.7 |
| FLAC with STREAMINFO bit depth patched to 20, hand-built 20-bit WAV header, CAF `ALAC_20` → `UnsupportedFormatError` | Edge case | 2.8, 2.9, 2.10 |
| Metadata fields on WAV, FLAC, CAF-ALAC fixtures | Example | 3.1 |
| Patched non-zero MD5 is read back; all-zero MD5 is `None` | Example, edge case | 3.2, 3.3 |
| Mixed-case Vorbis comments written with mutagen are read as lowercase keys | Example | 3.4 |
| Reconciliation helper given disagreeing values keeps decoder values and records a warning | Example | 3.5 |
| All-zero MD5 → `NOT_PRESENT`; WAV → `NOT_APPLICABLE`; hex strings are lowercase, 32 chars | Edge case, example | 4.4, 4.5, 4.6 |
| All-zero samples → `SILENT`; float WAV → `NOT_APPLICABLE` | Edge case, example | 5.5, 5.6 |
| 997 Hz mono sine at amplitude A: integrated = `20·log10(A) − 3.01` ± 0.1 LU | Example | 6.1 |
| 0.3 s clip, 6-channel audio, and silence → integrated and LRA `None`; 2.5 s clip → LRA `None` | Edge case | 6.2, 6.4 |
| EBU Tech 3342 case 1 (20 s at −20 dBFS then 20 s at −30 dBFS, stereo): LRA = 10 ± 1 LU | Example | 6.3 |
| Sine of amplitude A: sample peak = `20·log10(A)` | Example | 7.1 |
| Sine at fs/4 with 45° phase: sample peak reads A/√2, true peak within 0.5 dB of A, at 44.1, 96, and 192 kHz | Example | 7.2 |
| Silence → peaks `None` | Edge case | 7.4 |
| Full-scale sine → DR 0; stereo with one silent channel → DR from the other channel | Example | 8.1, 8.2 |
| Signal whose only loud peak lies in the trailing partial block → peak ignored | Edge case | 8.3 |
| 1 s signal → one block, DR computed | Edge case | 8.4 |
| Silence → DR `None`, crest factor `None`; sine → crest factor 3.01 dB | Edge case, example | 8.5, 8.6 |
| `min_run_length=0` raises `ValueError` | Edge case | 9.6 |
| Silence and 1 s clip → `INCONCLUSIVE`, confidence 0 | Edge case | 10.3 |
| 20 kHz tone over full-band noise: spectrogram row containing 20 kHz holds the column maximum; verdict is not `LOSSY_SOURCE` | Example | 12.1, 13.1 |
| Invalid `n_fft`, bin limits, and `floor_db` raise `ValueError` | Edge case | 13.9 |
| `analyze_file` on WAV, FLAC, CAF-ALAC fixtures returns a populated report; `open_audio` called once (spy) | Integration | 14.1 |
| 16-bit full-scale runs zero-padded into 24-bit FLAC are counted as clipping by `analyze_file` | Example | 14.2 |
| `include_spectrogram` on and off | Example | 14.4 |
| Subprocess imports `backend.dsp` and checks `sys.modules` for `fastapi`, `starlette`, `httpx`, `requests` | Smoke | 14.5 |
| Hypothesis profile loaded with `max_examples >= 100`; signal helpers importable | Smoke | 15.1, 15.2, 15.3 |

### Property-based tests

One Hypothesis test per correctness property below, at least 100 examples each. Generators keep signals short (≤ 12 s at 44.1/48 kHz) so the suite stays under a few minutes.

## Correctness Properties

### Property 1: Integer PCM decode round trip

*For any* integer sample array with 1–2 channels, any bit depth valid for the chosen container (WAV: 8/16/24/32, FLAC: 8/16/24, CAF-ALAC: 16/24), writing the file and decoding it with `open_audio` returns an int32 array of shape (frames, channels) whose values equal the written native-scale values.

**Validates: Requirements 2.1, 2.2**

### Property 2: Float WAV decode round trip

*For any* float32 sample array written as a FLOAT WAV, `open_audio` returns float64 samples exactly equal to the written values.

**Validates: Requirements 2.3**

### Property 3: Float view scaling

*For any* integer `DecodedAudio` with bit depth b, every element of `float_samples` equals `samples / 2**(b-1)` and lies in `[-1, 1)`.

**Validates: Requirements 2.6**

### Property 4: MD5 packing matches the FLAC reference layout

*For any* native integer array and bit depth b ∈ {8, 16, 24}, `compute_pcm_md5` equals the MD5 of a pure-Python reference that packs each interleaved sample with `int.to_bytes(ceil(b/8), "little", signed=True)`.

**Validates: Requirements 4.1**

### Property 5: MD5 verification status

*For any* generated FLAC file, patching STREAMINFO with the reference MD5 yields `MATCH`, and patching it with any different non-zero 16-byte value yields `MISMATCH`.

**Validates: Requirements 4.2, 4.3**

### Property 6: Effective bit depth detection

*For any* container depth b, padding p ∈ [0, b−1], and non-silent sample array whose values are multiples of 2^p with at least one value an odd multiple of 2^p, `analyze_bit_depth` reports `padded_bits = p`, `effective_bits = b − p`, and `is_zero_padded = (p > 0)`.

**Validates: Requirements 5.1, 5.2, 5.3, 5.4**

### Property 7: Loudness gain shift

*For any* noise signal of 4–8 s whose integrated loudness is above −50 LUFS and any gain g in [−20, 0] dB that keeps it above −60 LUFS, applying the gain changes integrated loudness by g ± 0.05 LU and changes loudness range by at most 0.1 LU.

**Validates: Requirements 6.1, 6.3**

### Property 8: K-weighting agrees with pyloudnorm

*For any* stationary noise signal of 4–8 s at 44.1 or 48 kHz, the ungated mean of the in-house K-weighted power, expressed as `-0.691 + 10·log10(...)`, is within 0.1 LU of `pyloudnorm` integrated loudness.

**Validates: Requirements 6.3**

### Property 9: Two-level loudness range

*For any* pair of 997 Hz sine levels whose difference d is in [2, 15] dB, each held for 10 s, `loudness_range` returns d ± 1 LU.

**Validates: Requirements 6.3**

### Property 10: True peak bounds

*For any* non-silent signal, `true_peak_dbtp ≥ sample_peak_dbfs`; and *for any* sine with frequency in [100 Hz, 0.4·fs], random phase, and amplitude A ≤ 0.9, `true_peak_dbtp` is within 0.5 dB of `20·log10(A)`.

**Validates: Requirements 7.2, 7.3**

### Property 11: DR score gain invariance

*For any* non-silent signal of 6–12 s and any gain that keeps every sample below full scale, each per-channel DR value changes by less than 0.01 dB.

**Validates: Requirements 8.1, 8.2**

### Property 12: Clipping run counting

*For any* non-clipping integer signal (with optional padding p) into which a set of separated full-scale runs of random lengths and signs are injected, `count_clipping` reports `clipped_samples` = sum of run lengths ≥ `min_run_length`, `clip_events` = number of such runs, and `longest_run` = maximum injected run length.

**Validates: Requirements 9.1, 9.2, 9.3, 9.4, 9.5**

### Property 13: Full-band content is authentic

*For any* white-noise signal of 6–10 s at 44.1 or 48 kHz, RMS in [−30, −10] dBFS, quantized to 16 or 24 bits with TPDF dither, `detect_transcode` returns `AUTHENTIC_LOSSLESS` with `cutoff_hz = None`.

**Validates: Requirements 11.1, 11.2, 12.1**

### Property 14: Strong band limit is a lossy source

*For any* white-noise signal brick-wall low-passed at fc ∈ [12 kHz, 19.2 kHz] and quantized to 16 bits with TPDF dither, `detect_transcode` returns `LOSSY_SOURCE` with `|cutoff_hz − fc| ≤ 300 Hz`.

**Validates: Requirements 11.2, 11.3, 12.2**

### Property 15: Weak band limit is a suspected transcode

*For any* 44.1 kHz white-noise signal brick-wall low-passed at fc ∈ [19.8 kHz, 20.6 kHz] and quantized to 16 bits, `detect_transcode` returns `SUSPECTED_TRANSCODE` with `|cutoff_hz − fc| ≤ 300 Hz`.

**Validates: Requirements 11.3, 12.3**

### Property 16: Quiet intro does not change the verdict

*For any* signal from Property 13 or Property 14, prepending 2–10 s of the same content attenuated to below −60 dBFS RMS leaves the verdict unchanged.

**Validates: Requirements 10.2**

### Property 17: Transcode report invariants

*For any* generated signal (noise, low-passed noise, tones, silence, mixtures), the report satisfies all of the following:

- `confidence` and `agreement` are in [0, 1].
- At most 8 segments are reported. Their start offsets are distinct multiples of the segment length, and each has `rms_dbfs ≥ −50`.
- `nyquist_hz` equals `sample_rate / 2`.
- `cutoff_hz is None` exactly when the verdict is `AUTHENTIC_LOSSLESS` or `INCONCLUSIVE`. `INCONCLUSIVE` occurs exactly when fewer than 5 segments are reported.
- For `LOSSY_SOURCE` and `SUSPECTED_TRANSCODE`, `confidence` equals `agreement × clamp(median agreeing drop / 50, 0, 1)` recomputed from the reported segments.

**Validates: Requirements 10.1, 10.2, 10.3, 12.1, 12.4, 12.5, 12.6**

### Property 18: Spectrogram shape and range

*For any* signal length, channel count, `n_fft` ∈ {256, …, 8192}, and bin limits, the `db` matrix has shape `(min(n_fft/2+1, max_freq_bins), min(n_frames, max_time_bins))`, every value is finite and in `[floor_db, 0]`, and edge arrays are strictly increasing with lengths rows+1 and cols+1.

**Validates: Requirements 13.3, 13.4, 13.5, 13.6, 13.8**

### Property 19: Spectrogram channel combination

*For any* mono signal x, the spectrogram of the two-channel signal [x, x] equals the spectrogram of x, and *for any* two-channel signal, swapping the channels leaves the spectrogram unchanged.

**Validates: Requirements 13.2**

### Property 20: Spectrogram tone localization

*For any* sine with frequency in [200 Hz, 0.9·Nyquist] and amplitude A in [0.01, 1.0], the row holding the maximum of every column has frequency edges within one FFT bin of the tone frequency, and that maximum is within [20·log10(A) − 1.5, 20·log10(A) + 0.1] dB.

**Validates: Requirements 13.1**

### Property 21: uint8 quantization is monotone with fixed endpoints

*For any* `SpectrogramData`, `to_uint8` is non-decreasing in `db`, maps `floor_db` to 0 and 0 dBFS to 255.

**Validates: Requirements 13.7**

### Property 22: Analyses never raise and serialize to strict JSON

*For any* generated signal (including silence, sub-second clips, 6-channel audio, and float samples beyond ±1.0), `analyze_audio(..., include_spectrogram=True)` completes without raising, and its `to_dict()` passes `json.dumps(..., allow_nan=False)`.

**Validates: Requirements 14.3, 14.6**
