# Lossless Studio

A local lossless audio analyzer, spectrogram inspector, and library manager built with a **Python/FastAPI** backend, **React/TypeScript** frontend, and a **Tauri v2** native macOS desktop wrapper.

## Features
- **Lossless audio analysis:** Spectral analysis, dynamic range (DR) scoring, loudness normalization, and upsampled hi-res detection across **FLAC**, **WAV**, and **AIFF** files.
- **Native macOS desktop app:** Lightweight **Tauri v2** (`WKWebView`) wrapper with automatic backend lifecycle management (starts the FastAPI server on launch and shuts it down cleanly on quit).
- **Synced playback & lyrics:** Smooth Web Audio volume/seek ramping and low-latency synced lyrics designed for macOS WebKit.
- **Waveform seeking** shows audio peaks in the mini player and Now Playing. Click or drag to seek.

### Editing lyrics and recovering tags

In **Now Playing → Lyrics**, choose **Edit lyrics** or **Add lyrics**. Paste text or import an LRC file. Press **⌘ Enter** as each line starts, adjust timing in 100 ms steps, then preview and save. FLAC, WAV and MP4 support embedded edits. **Restore previous** loads the last replaced lyrics for that file path from local app storage.

Open a song’s **… → Edit metadata → Recover missing tags**. Match audio against the local library or search iTunes by text. Choose a result to fill blank fields, review it, then save. Existing tags and manual edits stay intact.

Optional [AcoustID fingerprint lookup](https://acoustid.org/webservice) needs Chromaprint’s `fpcalc` on the backend’s `PATH` and an application key in `LOSSLESS_ACOUSTID_KEY` when starting the backend. **Identify with AcoustID** sends the fingerprint and duration. **Search iTunes** sends the search text. Neither uploads the audio file.

## Download (macOS)
Prebuilt `.dmg` installers for both **Intel (`x86_64`)** and **Apple Silicon (`aarch64`, M1–M5+)** are available on the [Releases](../../releases) page once published via GitHub Actions.

### First Launch (Unsigned App)
Because the release build is not signed with an Apple Developer certificate, macOS Gatekeeper will block it the first time you open it. After dragging **Lossless Studio.app** to `/Applications`, run this once in Terminal:

```bash
xattr -cr "/Applications/Lossless Studio.app"
