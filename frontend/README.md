# Lossless Studio frontend

React 19 + TypeScript + Vite + Tailwind CSS 4 + Lucide + `@tanstack/react-virtual`.

```sh
# terminal 1 (repo root)
.venv/bin/python -m backend.api.app        # API on 127.0.0.1:8000
# terminal 2
cd frontend && npm install && npm run dev  # http://localhost:5173, /api is proxied
npm test                                   # vitest
npm run build                              # typecheck + production bundle
```

## Desktop app (Tauri v2, macOS)

`frontend/src-tauri/` wraps the UI in a native window and runs the backend for you, so no terminal
windows are needed. Requirements: Rust (`rustup`), Xcode command line tools, and `npm install`.

```sh
cd frontend
npm run tauri:dev     # starts Vite, the backend (../.venv/bin/python -m backend.api.app) and the window
npm run tauri:build   # builds Lossless Studio.app and a .dmg under src-tauri/target/release/bundle/
```

- The window opens only once `GET /api/tracks` answers, so the library never loads before the
  backend is ready. If something already serves port 8000, it is used and left running on exit.
- Closing the window (or Cmd+Q) sends the backend it started SIGTERM, then SIGKILL after 5 s.
- Set `LOSSLESS_CONTACT` (an email or URL) in the environment of the app for artwork lookups.
- A release build looks for a PyInstaller binary named `lossless-backend` next to the app executable.
  To bundle one, put it at `src-tauri/binaries/lossless-backend-<target-triple>` (for example
  `-x86_64-apple-darwin`) and build with
  `npm run tauri:build -- --config src-tauri/tauri.sidecar.conf.json`. Without a sidecar it falls back to
  this repository's `.venv`, which is enough for an app used on the machine that built it.
- The packaged app serves the UI from `tauri://localhost` and calls the backend on
  `http://127.0.0.1:8000` directly (the backend allows that origin); `tauri dev` uses the Vite proxy
  like the browser does.

## Notes

- **Library loading.** The API has no text-search or album-list endpoint, so the app pages through
  `GET /api/tracks` (1000 per page) with the section/facet/sort filters applied server-side. Search and the
  album grid are computed client-side from the loaded rows. A `q=` parameter and `GET /api/albums` on the
  backend would remove the full download for very large libraries.
- **Playback.** Two `<audio>` elements stream `/api/tracks/{id}/stream` (HTTP Range) into one `AudioContext`
  through per-voice `GainNode`s. In A/B mode both decks play the same timeline and the louder deck is
  attenuated to the quieter deck's Integrated LUFS. Gapless handoff is timer-scheduled
  (`HTMLMediaElement` has no sample-accurate start), so a gap of a few ms is possible.
- **Browser support.** FLAC and WAV play in Chrome, Firefox and Safari. ALAC (`.m4a`, `.caf`) plays in Safari only;
  elsewhere the app shows a playback error toast.
- **Shortcuts.** Space play/pause, `A`/`B` switch decks while comparing, Esc closes drawers and dialogs.
