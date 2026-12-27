"""Library CRUD queries on top of ``Database``.

All SQL uses bound parameters. The only interpolated fragments are column and
ordering expressions that come from fixed tables in this package.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import time
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

from backend.db.database import Database
from backend.db.models import (
    REPORT_COLUMNS,
    SORT_COLUMNS,
    Cover,
    FileState,
    JobStatus,
    ScanCounters,
    ScanJob,
    TagInfo,
    TrackQuery,
    TrackRecord,
    TrackStatus,
    analysis_report_dict,
    report_to_columns,
    spectrogram_dict,
)

_SPEC_BLOBS = ("spec_freq_edges", "spec_time_edges", "spec_data")
_TAG_COLUMNS = (
    "title", "artist", "album_artist", "album", "genre", "date",
    "track_number", "track_total", "disc_number", "disc_total",
)  # fmt: skip
_TRACK_FACT_COLUMNS = (
    "codec", "sample_rate", "bit_depth", "channels", "duration_sec", "bitrate", "chromaprint",
)  # fmt: skip

# Columns returned by list_tracks: file facts, tags, and the analysis summary.
_LIST_SELECT = """
    t.id, t.file_path, t.status, t.error, t.scanned_at, t.album_id,
    t.title, t.artist, t.album_artist, t.album, t.genre, t.date, t.year,
    t.track_number, t.track_total, t.disc_number, t.disc_total,
    t.codec, t.sample_rate, t.bit_depth, t.channels, t.duration_sec,
    t.bitrate, t.file_size, t.mtime,
    r.dr_score, r.integrated_lufs, r.true_peak_dbtp,
    r.transcode_verdict, r.transcode_confidence, r.transcode_cutoff_hz,
    r.md5_status, r.clipped_samples
"""

_YEAR_RE = re.compile(r"^\s*(\d{4})")


def _year(date: str | int | None) -> int | None:
    if not isinstance(date, str):
        return None
    m = _YEAR_RE.match(date)
    return int(m.group(1)) if m else None


def path_prefix_range(root: str) -> tuple[str, str]:
    """``(lo, hi)`` such that ``lo <= p < hi`` selects paths under ``root``.

    ``hi`` is the prefix with its final ``/`` bumped to the next character, which
    avoids ``LIKE`` and its escaping rules (paths may contain ``%`` and ``_``).
    """
    prefix = root if root.endswith(os.sep) else root + os.sep
    return prefix, prefix[:-1] + chr(ord(prefix[-1]) + 1)


def album_key(title: str, album_artist: str | None, file_path: str) -> str:
    """Identity of an album: (album artist, title), case-insensitive.

    Without an album-artist tag the folder joins the key, so two unrelated
    albums that share a title (``Greatest Hits``) stay separate.
    """
    artist = (album_artist or "").strip().casefold()
    folder = "" if artist else os.path.dirname(file_path)
    return f"{artist}\x1f{title.strip().casefold()}\x1f{folder}"


def _placeholders(n: int) -> str:
    return ",".join("?" * n)


class Library:
    def __init__(self, db: Database) -> None:
        self.db = db

    # -- incremental scan support -------------------------------------------

    def get_file_index(self, root: str) -> dict[str, FileState]:
        """Stored state of every indexed file under ``root``."""
        lo, hi = path_prefix_range(root)
        with self.db.read() as conn:
            rows = conn.execute(
                "SELECT file_path, mtime, file_size, status FROM tracks "
                "WHERE file_path >= ? AND file_path < ?",
                (lo, hi),
            ).fetchall()
        return {
            r["file_path"]: FileState(r["mtime"], r["file_size"], TrackStatus(r["status"]))
            for r in rows
        }

    def get_file_state(self, path: str) -> FileState | None:
        row = self.db.connect().execute(
            "SELECT mtime, file_size, status FROM tracks WHERE file_path = ?", (path,)
        ).fetchone()
        if row is None:
            return None
        return FileState(row["mtime"], row["file_size"], TrackStatus(row["status"]))

    # -- writes --------------------------------------------------------------

    def upsert_track(self, rec: TrackRecord) -> int:
        """Insert or replace one file's row, its report, and its album link.

        The track keeps its id across re-scans. Runs as one transaction, so a
        reader never sees a track without the report that belongs to it.
        """
        now = time.time()
        tags = rec.tags
        fields: Mapping[str, Any] = tags.fields if tags else {}
        with self.db.write() as conn:
            old = conn.execute(
                "SELECT album_id FROM tracks WHERE file_path = ?", (rec.file_path,)
            ).fetchone()
            album_id = self._resolve_album(conn, tags, rec.file_path, now)

            columns: dict[str, Any] = {
                "file_path": rec.file_path,
                "mtime": rec.mtime,
                "file_size": rec.file_size,
                "status": rec.status.value,
                "error": rec.error,
                "scanned_at": now,
                "album_id": album_id,
                "cover_sha256": tags.cover.sha256 if tags and tags.cover else None,
                "year": _year(fields.get("date")),
                "tags_json": json.dumps({k: list(v) for k, v in (tags.raw if tags else {}).items()}),
            }
            columns.update({c: fields.get(c) for c in _TAG_COLUMNS})
            columns.update({c: getattr(rec, c) for c in _TRACK_FACT_COLUMNS})

            names = list(columns)
            updates = ", ".join(f"{c} = excluded.{c}" for c in names if c != "file_path")
            # An external replacement no longer belongs to a previous artwork edit.
            updates += (", auto_cover_sha256 = CASE WHEN tracks.mtime = excluded.mtime "
                        "AND tracks.file_size = excluded.file_size "
                        "AND tracks.cover_sha256 = excluded.cover_sha256 THEN tracks.auto_cover_sha256 END")
            track_id: int = conn.execute(
                f"INSERT INTO tracks ({', '.join(names)}) VALUES ({_placeholders(len(names))}) "
                f"ON CONFLICT(file_path) DO UPDATE SET {updates} RETURNING id",
                list(columns.values()),
            ).fetchone()[0]

            conn.execute("DELETE FROM analysis_reports WHERE track_id = ?", (track_id,))
            if rec.report is not None:
                rcols = report_to_columns(rec.report, now)
                conn.execute(
                    f"INSERT INTO analysis_reports (track_id, {', '.join(REPORT_COLUMNS)}) "
                    f"VALUES (?, {_placeholders(len(REPORT_COLUMNS))})",
                    [track_id, *(rcols[c] for c in REPORT_COLUMNS)],
                )

            if old is not None and old["album_id"] not in (None, album_id):
                self._delete_album_if_orphan(conn, old["album_id"])
        return track_id

    def update_track_tags(
        self, track_id: int, mtime: int, file_size: int, tags: TagInfo, added_cover: str | None = None
    ) -> None:
        """Record a tag edit: new tags, album link, and the file's new stat.

        Storing the new ``mtime``/``file_size`` makes the next scan treat the
        file as unchanged, so an edit does not trigger a re-analysis.
        """
        now = time.time()
        with self.db.write() as conn:
            row = conn.execute(
                "SELECT file_path, album_id, auto_cover_sha256 FROM tracks WHERE id = ?", (track_id,)
            ).fetchone()
            if row is None:
                raise KeyError(track_id)
            album_id = self._resolve_album(conn, tags, row["file_path"], now)
            columns: dict[str, Any] = {c: tags.fields.get(c) for c in _TAG_COLUMNS}
            cover_hash = tags.cover.sha256 if tags.cover else None
            if album_id == row["album_id"] and cover_hash == row["auto_cover_sha256"]:
                added_cover = cover_hash
            columns.update(
                cover_sha256=cover_hash,
                auto_cover_sha256=added_cover,
                year=_year(tags.fields.get("date")),
                tags_json=json.dumps({k: list(v) for k, v in tags.raw.items()}),
                album_id=album_id,
                mtime=mtime,
                file_size=file_size,
            )
            conn.execute(
                f"UPDATE tracks SET {', '.join(f'{c} = ?' for c in columns)} WHERE id = ?",
                [*columns.values(), track_id],
            )
            if row["album_id"] not in (None, album_id):
                self._delete_album_if_orphan(conn, row["album_id"])

    def delete_paths(self, paths: Iterable[str]) -> int:
        """Delete tracks (and, by cascade, their reports) by exact path."""
        removed = 0
        paths = list(paths)
        with self.db.write() as conn:
            for i in range(0, len(paths), 500):
                batch = paths[i : i + 500]
                removed += conn.execute(
                    f"DELETE FROM tracks WHERE file_path IN ({_placeholders(len(batch))})", batch
                ).rowcount
            self._delete_orphan_albums(conn)
        return removed

    def delete_under(self, root: str) -> int:
        """Delete every track below directory ``root``."""
        lo, hi = path_prefix_range(root)
        with self.db.write() as conn:
            removed = conn.execute(
                "DELETE FROM tracks WHERE file_path >= ? AND file_path < ?", (lo, hi)
            ).rowcount
            self._delete_orphan_albums(conn)
        return removed

    # -- albums --------------------------------------------------------------

    @staticmethod
    def _resolve_album(
        conn: sqlite3.Connection, tags: TagInfo | None, file_path: str, now: float
    ) -> int | None:
        title = tags.fields.get("album") if tags else None
        if not isinstance(title, str) or not title.strip():
            return None
        assert tags is not None
        album_artist = tags.fields.get("album_artist")
        album_artist = album_artist if isinstance(album_artist, str) else None
        cover: Cover | None = tags.cover
        # A track with valid cover art replaces the album's; one without leaves it.
        return conn.execute(
            """
            INSERT INTO albums (album_key, title, album_artist, year,
                                cover_art, cover_mime, cover_sha256, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(album_key) DO UPDATE SET
                year = COALESCE(albums.year, excluded.year),
                cover_art = COALESCE(excluded.cover_art, albums.cover_art),
                cover_mime = COALESCE(excluded.cover_mime, albums.cover_mime),
                cover_sha256 = COALESCE(excluded.cover_sha256, albums.cover_sha256)
            RETURNING id
            """,
            (
                album_key(title, album_artist, file_path),
                title.strip(),
                album_artist,
                _year(tags.fields.get("date")),
                cover.data if cover else None,
                cover.mime if cover else None,
                cover.sha256 if cover else None,
                now,
            ),
        ).fetchone()[0]

    @staticmethod
    def _delete_album_if_orphan(conn: sqlite3.Connection, album_id: int) -> None:
        conn.execute(
            "DELETE FROM albums WHERE id = ? "
            "AND NOT EXISTS (SELECT 1 FROM tracks WHERE album_id = albums.id)",
            (album_id,),
        )

    @staticmethod
    def _delete_orphan_albums(conn: sqlite3.Connection) -> None:
        conn.execute(
            "DELETE FROM albums WHERE NOT EXISTS (SELECT 1 FROM tracks WHERE album_id = albums.id)"
        )

    def get_album(self, album_id: int) -> sqlite3.Row | None:
        return self.db.connect().execute(
            "SELECT id, title, album_artist, cover_sha256 FROM albums WHERE id = ?", (album_id,)
        ).fetchone()

    def album_track_ids(self, album_id: int) -> list[int]:
        rows = self.db.connect().execute(
            "SELECT id FROM tracks WHERE album_id = ? ORDER BY id", (album_id,)
        ).fetchall()
        return [r["id"] for r in rows]

    def set_album_cover(self, album_id: int, cover: Cover) -> None:
        with self.db.write() as conn:
            conn.execute(
                "UPDATE albums SET cover_art = ?, cover_mime = ?, cover_sha256 = ? WHERE id = ?",
                (cover.data, cover.mime, cover.sha256, album_id),
            )

    def clear_album_cover_if(self, album_id: int, sha256: str) -> bool:
        """Clear the album cover only when it is the image with hash ``sha256``."""
        with self.db.write() as conn:
            cur = conn.execute(
                "UPDATE albums SET cover_art = NULL, cover_mime = NULL, cover_sha256 = NULL "
                "WHERE id = ? AND cover_sha256 = ? AND NOT EXISTS "
                "(SELECT 1 FROM tracks WHERE album_id = ? AND cover_sha256 = ?)",
                (album_id, sha256, album_id, sha256),
            )
            return cur.rowcount > 0

    def get_album_cover(self, album_id: int) -> tuple[bytes, str, str] | None:
        """``(image bytes, mime type, sha256)`` or ``None`` when absent."""
        row = self.db.connect().execute(
            "SELECT cover_art, cover_mime, cover_sha256 FROM albums WHERE id = ?", (album_id,)
        ).fetchone()
        if row is None or row["cover_art"] is None:
            return None
        return bytes(row["cover_art"]), row["cover_mime"], row["cover_sha256"]

    # -- track reads ---------------------------------------------------------

    def get_track(self, track_id: int) -> sqlite3.Row | None:
        return self.db.connect().execute(
            "SELECT * FROM tracks WHERE id = ?", (track_id,)
        ).fetchone()

    def get_tracks(self, track_ids: Sequence[int]) -> dict[int, sqlite3.Row]:
        if not track_ids:
            return {}
        rows = self.db.connect().execute(
            f"SELECT * FROM tracks WHERE id IN ({_placeholders(len(track_ids))})",
            list(track_ids),
        ).fetchall()
        return {r["id"]: r for r in rows}

    def list_tracks(self, q: TrackQuery) -> tuple[int, list[sqlite3.Row]]:
        """``(total matching rows, one page of rows)``."""
        where: list[str] = []
        params: list[Any] = []
        for column, values in (
            ("t.sample_rate", q.sample_rates),
            ("t.bit_depth", q.bit_depths),
            ("t.codec", q.codecs),
            ("r.transcode_verdict", q.verdicts),
        ):
            if values:
                where.append(f"{column} IN ({_placeholders(len(values))})")
                params.extend(values)
        if q.dr_min is not None:
            where.append("r.dr_score >= ?")
            params.append(q.dr_min)
        if q.dr_max is not None:
            where.append("r.dr_score <= ?")
            params.append(q.dr_max)
        where_sql = f"WHERE {' AND '.join(where)}" if where else ""

        order_expr, null_expr = SORT_COLUMNS[q.sort]
        direction = "DESC" if q.descending else "ASC"
        # Rows without a value sort last in both directions; id makes pages stable.
        order_sql = f"ORDER BY {null_expr} IS NULL, {order_expr} {direction}, t.id ASC"
        join = "FROM tracks t LEFT JOIN analysis_reports r ON r.track_id = t.id"

        with self.db.read() as conn:
            total = conn.execute(f"SELECT COUNT(*) {join} {where_sql}", params).fetchone()[0]
            rows = conn.execute(
                f"SELECT {_LIST_SELECT} {join} {where_sql} {order_sql} LIMIT ? OFFSET ?",
                [*params, q.limit, q.offset],
            ).fetchall()
        return total, rows

    # -- reports -------------------------------------------------------------

    def library_health(self) -> dict[str, Any]:
        """Group stored evidence on demand, without opening files or loading cover blobs."""
        with self.db.read() as conn:
            missing = [row[0] for row in conn.execute(
                "SELECT t.id FROM tracks t LEFT JOIN albums a ON t.album_id = a.id "
                "WHERE a.cover_sha256 IS NULL ORDER BY t.id"
            )]
            rows = conn.execute(
                "SELECT t.id, t.chromaprint, t.duration_sec, t.sample_rate, t.channels, t.bit_depth, "
                "r.frames, r.md5_computed_hex, r.integrated_lufs, r.sample_peak_dbfs, r.true_peak_dbtp "
                "FROM tracks t JOIN analysis_reports r ON r.track_id = t.id "
                "WHERE t.status = 'ok' ORDER BY t.duration_sec, t.id"
            ).fetchall()

        pcm: dict[tuple, list[int]] = {}
        acoustic: dict[tuple[str, float], list[int]] = {}
        first_duration: dict[str, float] = {}
        measurements: dict[tuple, list[int]] = {}
        unverified: set[int] = set()
        for row in rows:
            track_id = row["id"]
            shape = (row["sample_rate"], row["channels"], row["frames"])
            if digest := row["md5_computed_hex"]:
                pcm.setdefault((*shape, row["bit_depth"], digest), []).append(track_id)
            fingerprint, duration = row["chromaprint"], row["duration_sec"]
            if fingerprint and duration:
                # fpcalc can fingerprint only the beginning of a longer recording.
                if fingerprint not in first_duration or duration - first_duration[fingerprint] > 2:
                    first_duration[fingerprint] = duration
                acoustic.setdefault((fingerprint, first_duration[fingerprint]), []).append(track_id)
            if row["integrated_lufs"] is not None and row["sample_peak_dbfs"] is not None:
                key = (*shape, row["integrated_lufs"], row["sample_peak_dbfs"], row["true_peak_dbtp"])
                measurements.setdefault(key, []).append(track_id)
                if not digest and not fingerprint:
                    unverified.add(track_id)

        # Prefer the strongest evidence when the same group matches several ways.
        matches: dict[tuple[int, ...], str] = {}
        for kind, groups in (
            ("pcm", pcm.values()),
            ("chromaprint", acoustic.values()),
            ("analysis", (group for group in measurements.values() if not unverified.isdisjoint(group))),
        ):
            for ids in groups:
                if len(ids) > 1:
                    matches.setdefault(tuple(ids), kind)
        return {
            "missing_artwork": missing,
            "duplicates": [{"match": kind, "track_ids": ids} for ids, kind in matches.items()],
        }

    def matching_tags(self, track_id: int) -> list[dict]:
        """Only suggest tags from matching audio, never from similar loudness."""
        ids = {other for group in self.library_health()["duplicates"]
               if group["match"] != "analysis" and track_id in group["track_ids"]
               for other in group["track_ids"] if other != track_id}
        return [{key: row[key] for key in _TAG_COLUMNS} for row in self.get_tracks(sorted(ids)[:20]).values()
                if row["title"] or row["artist"] or row["album"]]

    def get_report(self, track_id: int) -> dict[str, Any] | None:
        """The stored ``AnalysisReport.to_dict()`` shape without the spectrogram."""
        columns = ", ".join(c for c in REPORT_COLUMNS if c not in _SPEC_BLOBS)
        with self.db.read() as conn:
            track = conn.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone()
            report = conn.execute(
                f"SELECT {columns} FROM analysis_reports WHERE track_id = ?", (track_id,)
            ).fetchone()
        if track is None or report is None:
            return None
        return analysis_report_dict(track, report)

    def get_spectrogram(self, track_id: int) -> dict[str, Any] | None:
        row = self.db.connect().execute(
            "SELECT spec_rows, spec_cols, spec_floor_db, spec_sample_rate, spec_n_fft, "
            "spec_freq_edges, spec_time_edges, spec_data "
            "FROM analysis_reports WHERE track_id = ?",
            (track_id,),
        ).fetchone()
        return spectrogram_dict(row) if row is not None else None

    # -- scan jobs -----------------------------------------------------------

    def create_job(self, root: str, *, force: bool, prune: bool) -> ScanJob:
        now = time.time()
        with self.db.write() as conn:
            job_id = conn.execute(
                "INSERT INTO scan_jobs (root_path, status, force, prune, created_at) "
                "VALUES (?, ?, ?, ?, ?) RETURNING id",
                (root, JobStatus.QUEUED.value, int(force), int(prune), now),
            ).fetchone()[0]
        return ScanJob(
            id=job_id, root_path=root, status=JobStatus.QUEUED, force=force, prune=prune,
            counters=ScanCounters(), created_at=now,
        )  # fmt: skip

    def save_job(self, job: ScanJob) -> None:
        c = job.counters
        with self.db.write() as conn:
            conn.execute(
                "UPDATE scan_jobs SET status = ?, discovered = ?, skipped = ?, analyzed = ?, "
                "failed = ?, removed = ?, message = ?, started_at = ?, finished_at = ? "
                "WHERE id = ?",
                (
                    job.status.value, c.discovered, c.skipped, c.analyzed, c.failed, c.removed,
                    job.message, job.started_at, job.finished_at, job.id,
                ),
            )  # fmt: skip

    def get_job(self, job_id: int | None = None) -> ScanJob | None:
        """Job ``job_id``, or the most recent job when ``job_id`` is ``None``."""
        conn = self.db.connect()
        if job_id is None:
            row = conn.execute("SELECT * FROM scan_jobs ORDER BY id DESC LIMIT 1").fetchone()
        else:
            row = conn.execute("SELECT * FROM scan_jobs WHERE id = ?", (job_id,)).fetchone()
        return ScanJob.from_row(row) if row is not None else None

    def fail_unfinished_jobs(self, message: str) -> int:
        """Mark jobs left queued/running by a previous process as failed."""
        with self.db.write() as conn:
            return conn.execute(
                "UPDATE scan_jobs SET status = 'failed', message = ?, finished_at = ? "
                "WHERE status IN ('queued', 'running')",
                (message, time.time()),
            ).rowcount
