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
