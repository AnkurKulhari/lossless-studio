---
inclusion: fileMatch
fileMatchPattern: "backend/dsp/**/*.py"
---
# Lossless Audio DSP Rules
- **Transcode ("Fake FLAC") Detection:** Run STFT (Hann window, 4096-point FFT) across at least 5 high-energy segments of a track to avoid quiet-intro false positives. Flag hard frequency roll-offs (~16 kHz for 128 kbps MP3, ~19-20 kHz for 320 kbps MP3/AAC) vs. genuine spectral energy reaching Nyquist (`sample_rate / 2`).
- **Bit-Depth Verification:** Inspect raw PCM integer samples across the full track to detect zero-padded 24-bit containers (16-bit audio padded with 8 trailing zero bits).
- **Dynamic Range & Loudness:** Measure ITU-R BS.1770-4 Integrated LUFS and True Peak (dBTP) via `pyloudnorm`, plus Dynamic Range (crest factor / DR score) and consecutive clipped sample counts.
- **Integrity:** Verify embedded FLAC streaminfo MD5 checksums against decoded PCM frames.
