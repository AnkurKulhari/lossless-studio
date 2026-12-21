"""SQLite connection manager and schema.

The database runs in WAL mode so API reads never wait for scanner writes.
Each thread gets its own connection (``sqlite3`` connections must not be used
concurrently). Connections are in autocommit mode; ``read()`` and ``write()``
open explicit transactions. Writers use ``BEGIN IMMEDIATE`` so lock contention
shows up as a wait governed by ``busy_timeout``, never as a mid-transaction
``SQLITE_BUSY``.
"""
from __future__ import annotations

import sqlite3
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

SCHEMA_VERSION = 2
_MIN_SQLITE = (3, 35, 0)  # UPSERT ... RETURNING

_SCHEMA = """
CREATE TABLE albums (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    album_key     TEXT    NOT NULL UNIQUE,
    title         TEXT    NOT NULL,
    album_artist  TEXT,
    year          INTEGER,
    cover_art     BLOB,
    cover_mime    TEXT,
    cover_sha256  TEXT,
    created_at    REAL    NOT NULL
);

-- mtime is st_mtime_ns (integer nanoseconds), so equality is exact.
CREATE TABLE tracks (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path     TEXT    NOT NULL UNIQUE,
    mtime         INTEGER NOT NULL,
    file_size     INTEGER NOT NULL,
    status        TEXT    NOT NULL CHECK (status IN ('ok', 'error', 'decoder_unavailable')),
    error         TEXT,
    scanned_at    REAL    NOT NULL,
    album_id      INTEGER REFERENCES albums(id) ON DELETE SET NULL,
    title         TEXT,
    artist        TEXT,
    album_artist  TEXT,
    album         TEXT,
    genre         TEXT,
    date          TEXT,
    year          INTEGER,
    track_number  INTEGER,
    track_total   INTEGER,
    disc_number   INTEGER,
    disc_total    INTEGER,
    tags_json     TEXT    NOT NULL DEFAULT '{}',
    codec         TEXT,
    sample_rate   INTEGER,
    bit_depth     INTEGER,
    channels      INTEGER,
    duration_sec  REAL,
    bitrate       INTEGER,
    chromaprint   TEXT
);
CREATE INDEX idx_tracks_album       ON tracks(album_id, disc_number, track_number);
CREATE INDEX idx_tracks_sample_rate ON tracks(sample_rate);
CREATE INDEX idx_tracks_bit_depth   ON tracks(bit_depth);
CREATE INDEX idx_tracks_codec       ON tracks(codec);

CREATE TABLE analysis_reports (
    track_id                 INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
    analyzed_at              REAL    NOT NULL,
    container                TEXT    NOT NULL,
    sample_format            TEXT    NOT NULL,
    frames                   INTEGER NOT NULL,
    flac_md5                 TEXT,
    metadata_warnings        TEXT    NOT NULL,
    md5_status               TEXT    NOT NULL,
    md5_stored_hex           TEXT,
    md5_computed_hex         TEXT,
    bitdepth_status          TEXT    NOT NULL,
    bitdepth_container_bits  INTEGER,
    bitdepth_effective_bits  INTEGER,
    bitdepth_padded_bits     INTEGER NOT NULL,
    bitdepth_is_zero_padded  INTEGER NOT NULL,
    integrated_lufs          REAL,
    loudness_range_lu        REAL,
    true_peak_dbtp           REAL,
    sample_peak_dbfs         REAL,
    dr_score                 INTEGER,
    dr_channels              TEXT    NOT NULL,
    crest_factor_db          REAL,
    clip_min_run_length      INTEGER NOT NULL,
    clipped_samples          INTEGER NOT NULL,
    clip_events              INTEGER NOT NULL,
    clip_longest_run         INTEGER NOT NULL,
    transcode_verdict        TEXT    NOT NULL,
    transcode_cutoff_hz      REAL,
    transcode_confidence     REAL    NOT NULL,
    transcode_nyquist_hz     REAL    NOT NULL,
    transcode_agreement      REAL    NOT NULL,
    transcode_segments       TEXT    NOT NULL,
    spec_rows                INTEGER,
    spec_cols                INTEGER,
    spec_floor_db            REAL,
    spec_sample_rate         INTEGER,
    spec_n_fft               INTEGER,
    spec_freq_edges          BLOB,
    spec_time_edges          BLOB,
    spec_data                BLOB
);
CREATE INDEX idx_reports_dr      ON analysis_reports(dr_score);
CREATE INDEX idx_reports_verdict ON analysis_reports(transcode_verdict);

CREATE TABLE scan_jobs (
    id           INTEGER PRIMARY KEY,
    root_path    TEXT    NOT NULL,
    status       TEXT    NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
    force        INTEGER NOT NULL DEFAULT 0,
    prune        INTEGER NOT NULL DEFAULT 1,
    discovered   INTEGER NOT NULL DEFAULT 0,
    skipped      INTEGER NOT NULL DEFAULT 0,
    analyzed     INTEGER NOT NULL DEFAULT 0,
    failed       INTEGER NOT NULL DEFAULT 0,
    removed      INTEGER NOT NULL DEFAULT 0,
    message      TEXT,
    created_at   REAL    NOT NULL,
    started_at   REAL,
    finished_at  REAL
);
"""


class DatabaseError(Exception):
    """The database file cannot be used (wrong schema version, bad path, old SQLite)."""


class Database:
    """Thread-safe SQLite access for one database file."""

    def __init__(self, path: str | Path, *, busy_timeout_s: float = 30.0) -> None:
        if str(path) in ("", ":memory:") or str(path).startswith("file:"):
            # Every thread opens its own connection, so an in-memory database
            # would be a different empty database per thread, and WAL needs a file.
            raise DatabaseError("Database requires a file path (not :memory: or a URI)")
        if sqlite3.sqlite_version_info < _MIN_SQLITE:
            raise DatabaseError(
                f"SQLite {'.'.join(map(str, _MIN_SQLITE))}+ required, "
                f"found {sqlite3.sqlite_version}"
            )
        self.path = Path(path).expanduser()
        self._busy_timeout_s = busy_timeout_s
        self._local = threading.local()
        self._lock = threading.Lock()
        self._connections: list[sqlite3.Connection] = []
        self._closed = False
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._migrate()

    # -- connections ---------------------------------------------------------

    def connect(self) -> sqlite3.Connection:
        """Return this thread's connection, opening it on first use."""
        conn: sqlite3.Connection | None = getattr(self._local, "conn", None)
        if conn is not None:
            return conn
        with self._lock:
            if self._closed:
                raise DatabaseError("database is closed")
            conn = sqlite3.connect(
                self.path,
                timeout=self._busy_timeout_s,
                isolation_level=None,  # autocommit; transactions are explicit
                check_same_thread=False,  # only so close() may run on another thread
            )
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = NORMAL")  # safe under WAL
            conn.execute("PRAGMA foreign_keys = ON")
            self._connections.append(conn)
        self._local.conn = conn
        return conn

    @contextmanager
    def read(self) -> Iterator[sqlite3.Connection]:
        """One consistent snapshot for several SELECTs."""
        conn = self.connect()
        conn.execute("BEGIN")
        try:
            yield conn
        finally:
            conn.execute("COMMIT")

    @contextmanager
    def write(self) -> Iterator[sqlite3.Connection]:
        """A write transaction: commits on success, rolls back on any exception."""
        conn = self.connect()
        conn.execute("BEGIN IMMEDIATE")
        try:
            yield conn
        except BaseException:
            conn.execute("ROLLBACK")
            raise
        else:
            conn.execute("COMMIT")

    def close_thread_connection(self) -> None:
        """Release the connection of a short-lived scan coordinator."""
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            with self._lock:
                if conn in self._connections:
                    self._connections.remove(conn)
                    conn.close()
            del self._local.conn

    def close(self) -> None:
        """Close every thread's connection. The instance is unusable afterwards."""
        with self._lock:
            self._closed = True
            conns, self._connections = self._connections, []
        for conn in conns:
            try:
                conn.close()
            except sqlite3.Error:
                pass
        self._local = threading.local()

    # -- schema --------------------------------------------------------------

    def _migrate(self) -> None:
        conn = self.connect()
        # Rebuilding the two parent tables must not cascade to reports.
        conn.execute("PRAGMA foreign_keys = OFF")
        try:
            with self.write():
                version = conn.execute("PRAGMA user_version").fetchone()[0]
                if version > SCHEMA_VERSION:
                    raise DatabaseError(
                        f"{self.path} has schema version {version}; "
                        f"this build supports up to {SCHEMA_VERSION}"
                    )
                if version == SCHEMA_VERSION:
                    return
                for statement in _split_statements(_SCHEMA):
                    if version == 0 or statement.startswith("CREATE INDEX idx_tracks_"):
                        conn.execute(statement)
                    elif statement.startswith(("CREATE TABLE albums ", "CREATE TABLE tracks ")):
                        # SQLite requires a table rebuild to add AUTOINCREMENT.
                        table = statement.split()[2]
                        conn.execute(statement.replace(f"TABLE {table} ", f"TABLE new_{table} ", 1))
                        conn.execute(f"INSERT INTO new_{table} SELECT * FROM {table}")
                        conn.execute(f"DROP TABLE {table}")
                        conn.execute(f"ALTER TABLE new_{table} RENAME TO {table}")
                conn.execute("ALTER TABLE tracks ADD COLUMN auto_cover_sha256 TEXT")
                conn.execute("ALTER TABLE tracks ADD COLUMN cover_sha256 TEXT")
                if conn.execute("PRAGMA foreign_key_check").fetchone():
                    raise DatabaseError("broken library references during migration")
                conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
        finally:
            conn.execute("PRAGMA foreign_keys = ON")


def _split_statements(script: str) -> Iterator[str]:
    """Split a script with no string literals containing ';' into statements."""
    lines = (ln for ln in script.splitlines() if not ln.strip().startswith("--"))
    for statement in "\n".join(lines).split(";"):
        statement = statement.strip()
        if statement:
            yield statement
