"""Application factory.

Run with::

    uvicorn backend.api.app:create_app --factory --host 127.0.0.1

The library is local-first and has no authentication, so bind to loopback only.
"""
from __future__ import annotations

import logging
import os
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from backend.api.artwork import ArtworkFinder, ArtworkService
from backend.api.lrclib import LrclibClient
from backend.api.routes import router
from backend.api.state import AppState
from backend.db import Database, Library, Scanner


# The Vite dev server. In dev it proxies /api (same-origin), so CORS only matters
# when the page talks to the API directly.
DEV_ORIGINS = [
    "http://localhost:5173",
    # The packaged desktop app serves its UI from these origins and calls this API directly.
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
]


def default_db_path() -> Path:
    """``$LOSSLESS_DB``, else the platform's per-user data directory."""
    if env := os.environ.get("LOSSLESS_DB"):
        return Path(env).expanduser()
    if sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share"))
    return base / "LosslessStudio" / "library.db"


def create_app(
    db_path: str | Path | None = None,
    *,
    workers: int | None = None,
    fingerprint: bool = True,
    debounce_s: float = 1.5,
    lrclib: LrclibClient | None = None,
    artwork_finder: ArtworkFinder | None = None,
) -> FastAPI:
    """Build the app. The database opens on startup and closes on shutdown.

    ``workers`` bounds concurrent analyses (default: ``$LOSSLESS_WORKERS`` or
    ``min(2, cpu count)``); each in-flight analysis holds one decoded file in memory.
    """
    if workers is None:
        workers = int(os.environ.get("LOSSLESS_WORKERS") or min(2, os.cpu_count() or 1))

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        db = Database(db_path if db_path is not None else default_db_path())
        library = Library(db)
        scanner = Scanner(library, workers=workers, fingerprint=fingerprint, debounce_s=debounce_s)
        if not os.environ.get("LOSSLESS_CONTACT"):
            logging.getLogger(__name__).warning(
                "LOSSLESS_CONTACT is not set; MusicBrainz asks clients to include a contact "
                "(email or URL) in their User-Agent, and artwork lookups may be refused"
            )
        app.state.lossless = AppState(
            db=db,
            library=library,
            scanner=scanner,
            lrclib=lrclib or LrclibClient(),
            artwork=ArtworkService(library, artwork_finder or ArtworkFinder()),
        )
        try:
            yield
        finally:
            scanner.shutdown()
            db.close()

    app = FastAPI(title="Lossless Studio", lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=DEV_ORIGINS,
        allow_methods=["GET", "POST", "PUT", "PATCH", "OPTIONS"],
        allow_headers=["Content-Type", "Range", "If-None-Match"],
        expose_headers=["Content-Range", "Accept-Ranges", "Content-Length", "ETag"],
    )
    app.include_router(router)
    return app


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(create_app, factory=True, host="127.0.0.1", port=8000)
