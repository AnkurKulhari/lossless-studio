# Lossless Studio

A local lossless audio analyzer, spectrogram inspector, and library manager built with a **Python/FastAPI** backend, **React/TypeScript** frontend, and a **Tauri v2** native macOS desktop wrapper.

## Features
- **Lossless audio analysis:** Spectral analysis, dynamic range (DR) scoring, loudness normalization, and upsampled hi-res detection across **FLAC**, **WAV**, and **AIFF** files.
- **Native macOS desktop app:** Lightweight **Tauri v2** (`WKWebView`) wrapper with automatic backend lifecycle management (starts the FastAPI server on launch and shuts it down cleanly on quit).
- **Synced playback & lyrics:** Smooth Web Audio volume/seek ramping and low-latency synced lyrics designed for macOS WebKit.

## Download (macOS)
Prebuilt `.dmg` installers for both **Intel (`x86_64`)** and **Apple Silicon (`aarch64`, M1–M5+)** are available on the [Releases](../../releases) page once published via GitHub Actions.

### First Launch (Unsigned App)
Because the release build is not signed with an Apple Developer certificate, macOS Gatekeeper will block it the first time you open it. After dragging **Lossless Studio.app** to `/Applications`, run this once in Terminal:

```bash
xattr -cr "/Applications/Lossless Studio.app"
