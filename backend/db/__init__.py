"""SQLite library index: schema, queries, scanner, and tag editing."""
from backend.db.database import Database, DatabaseError
from backend.db.library import Library
from backend.db.scanner import ScanBusyError, Scanner, ScanRootError
from backend.db.tagger import TagEditResult, batch_edit_tags
from backend.db.tags import TagError

__all__ = [
    "Database",
    "DatabaseError",
    "Library",
    "ScanBusyError",
    "ScanRootError",
    "Scanner",
    "TagEditResult",
    "TagError",
    "batch_edit_tags",
]
