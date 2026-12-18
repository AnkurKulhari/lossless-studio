"""Objects shared by the API routes for the lifetime of the app."""
from __future__ import annotations

from dataclasses import dataclass

from backend.api.artwork import ArtworkService
from backend.api.lrclib import LrclibClient
from backend.db import Database, Library, Scanner


@dataclass(frozen=True)
class AppState:
    db: Database
    library: Library
    scanner: Scanner
    lrclib: LrclibClient
    artwork: ArtworkService
