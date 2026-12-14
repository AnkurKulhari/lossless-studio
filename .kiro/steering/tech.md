---
inclusion: always
---
# Tech Stack & Environment
- **Target Hardware/OS:** Intel macOS (local-first execution; no cloud file uploads).
- **Backend:** Python 3.11+, FastAPI, Uvicorn, SQLite (WAL mode).
- **DSP & Audio:** `soundfile` (libsndfile), `mutagen`, `numpy`, `scipy`, `pyloudnorm`, `pyacoustid`.
- **Frontend:** React 18+, TypeScript, Vite, Tailwind CSS, HTML5 Canvas (for high-DPI spectrograms).
- **Testing:** `pytest` and `hypothesis` (property-based testing on synthetic audio signals).
