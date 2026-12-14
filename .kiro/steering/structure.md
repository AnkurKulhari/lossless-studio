---
inclusion: always
---
# Project Structure
- `backend/dsp/` — Pure Python DSP modules (FFT, transcode detector, bit-depth analyzer, LUFS/DR, MD5 check). Must have zero FastAPI/HTTP dependencies.
- `backend/db/` — SQLite schema, connection manager, and library CRUD queries.
- `backend/api/` — FastAPI routers, Pydantic schemas, and background scanner workers.
- `backend/tests/` — Pytest suites and synthetic WAV fixture generators.
- `frontend/src/` — React + TypeScript UI, virtualized track table, spectrogram canvas, and A/B player.
