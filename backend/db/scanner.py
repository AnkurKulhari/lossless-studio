"""Incremental library scanner.

A scan walks a folder with ``os.scandir`` and compares each file's
``(mtime, size)`` with the database. Unchanged files are skipped; new and
changed files are analyzed on a worker thread pool and upserted. Scans and
file-system watching run on background threads, so API calls never wait on
analysis.

``watchdog`` keeps the index current after a scan. Every file-system event
reduces to "re-examine this path": events are debounced until a path has been
quiet, then the path is classified by what exists on disk (audio file,
directory, or gone). This makes the handler indifferent to how a platform
reports moves, renames, and coalesced events.
"""
from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import threading
import time
from collections.abc import Iterator
from concurrent.futures import Future, ThreadPoolExecutor, wait
from dataclasses import replace
from enum import Enum
from pathlib import Path

from watchdog.events import FileSystemEvent, FileSystemEventHandler
from watchdog.observers import Observer

from backend.db.library import Library
from backend.db.models import (
    JobStatus,
    ScanJob,
    TrackRecord,
    TrackStatus,
)
from backend.db.tags import read_tag_info
from backend.dsp import (
    DecoderUnavailableError,
    DspError,
    analyze_file,
    read_metadata,
)

log = logging.getLogger(__name__)

# The DSP reader identifies containers by magic bytes; extensions only decide
# which files are worth opening.
AUDIO_EXTENSIONS = frozenset({".flac", ".wav", ".wave", ".m4a", ".mp4", ".caf", ".aif", ".aiff", ".aifc"})
_MAX_ERROR_CHARS = 2000
_FPCALC_TIMEOUT_S = 60


class ScanBusyError(Exception):
    """A scan is already running."""

    def __init__(self, job: ScanJob) -> None:
        super().__init__(f"scan {job.id} of {job.root_path} is already running")
        self.job = job


class ScanRootError(ValueError):
    """The scan root does not exist or is not a directory."""


class Outcome(Enum):
    ANALYZED = "analyzed"
    FAILED = "failed"  # stored as an error row, or not stored at all


def is_audio_name(name: str) -> bool:
    return not name.startswith(".") and os.path.splitext(name)[1].lower() in AUDIO_EXTENSIONS


def _is_build_output(path: str) -> bool:
    # A music root can contain a checkout. Skip native build/test artifacts
    # without excluding user recordings named sample.wav or folders named target.
    build_dir = os.path.join(os.sep, "frontend", "src-tauri", "target", "")
    return build_dir in os.path.abspath(path) + os.sep


def iter_audio_files(root: str, errors: list[str] | None = None) -> Iterator[tuple[str, int, int]]:
    """Yield ``(path, st_mtime_ns, st_size)`` for each audio file under ``root``.

    Hidden entries (names starting with ``.``, which includes macOS ``._*``
    resource forks and this package's temp files) are skipped. Symlinked
    directories are followed once each, so link loops terminate. Directories
    that cannot be read are appended to ``errors`` and the walk continues.
    """
    errors = errors if errors is not None else []
    visited: set[tuple[int, int]] = set()
    stack = [root]
    while stack:
        directory = stack.pop()
        if _is_build_output(directory):
            continue
        try:
            st = os.stat(directory)
            if (st.st_dev, st.st_ino) in visited:
                continue
            visited.add((st.st_dev, st.st_ino))
            with os.scandir(directory) as it:
                entries = list(it)
        except OSError as exc:
            errors.append(f"{directory}: {exc.strerror or exc}")
            continue
        for entry in entries:
            if entry.name.startswith("."):
                continue
            try:
                if entry.is_dir():
                    stack.append(entry.path)
                elif is_audio_name(entry.name) and entry.is_file():
                    st = entry.stat()
                    yield entry.path, st.st_mtime_ns, st.st_size
            except OSError:  # broken symlink, or removed during the walk
                continue


class _Run:
    """Live state of the active scan job, shared by its worker threads."""

    def __init__(self, job: ScanJob) -> None:
        self.job = job
        self._lock = threading.Lock()
        self._last_flush = 0.0

    def add(self, **deltas: int) -> ScanJob | None:
        """Add to counters. Returns a snapshot when it is time to persist one."""
        with self._lock:
            for name, delta in deltas.items():
                setattr(self.job.counters, name, getattr(self.job.counters, name) + delta)
            now = time.monotonic()
            if now - self._last_flush < 1.0:
                return None
            self._last_flush = now
            return self._copy()

    def snapshot(self) -> ScanJob:
        with self._lock:
            return self._copy()

    def _copy(self) -> ScanJob:
        return replace(self.job, counters=replace(self.job.counters))


class Scanner:
    def __init__(
        self,
        library: Library,
        *,
        workers: int = 2,
        fingerprint: bool = True,
        debounce_s: float = 1.5,
    ) -> None:
        """``workers`` bounds concurrent analyses; each holds a decoded file in memory."""
        if workers < 1:
            raise ValueError("workers must be at least 1")
        self.library = library
        self.fingerprint = fingerprint
        self.debounce_s = debounce_s
        self._executor = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="analyze")
        self._lock = threading.Lock()
        self._active: _Run | None = None
        self._coordinator: threading.Thread | None = None
        self._stop = threading.Event()
        # watching
        self._observer: Observer | None = None
        self._watches: dict[str, object] = {}
        self._pending: dict[str, tuple[str, float]] = {}  # path -> (watch root, deadline)
        self._debouncer: threading.Thread | None = None
        library.fail_unfinished_jobs("interrupted: the server stopped during this scan")

    # -- scans ---------------------------------------------------------------

    def start_scan(
        self, root: str, *, force: bool = False, prune: bool = True, watch: bool = False
    ) -> ScanJob:
        """Start a background scan of ``root`` and return the queued job.

        Raises ``ScanRootError`` for a missing directory and ``ScanBusyError``
        when a scan is already running.
        """
        root_path = os.path.realpath(os.path.expanduser(root))
        if not os.path.isdir(root_path):
            raise ScanRootError(f"not a directory: {root}")
        with self._lock:
            if self._stop.is_set():
                raise RuntimeError("scanner is shut down")
            if self._active is not None:
                raise ScanBusyError(self._active.snapshot())
            job = self.library.create_job(root_path, force=force, prune=prune)
            run = _Run(job)
            self._active = run
            self._coordinator = threading.Thread(
                target=self._run_job, args=(run,), name=f"scan-{job.id}", daemon=True
            )
            self._coordinator.start()
        if watch:
            self.watch(root_path)
        return run.snapshot()

    def get_job(self, job_id: int | None = None) -> ScanJob | None:
        """Live state for the running job, otherwise the stored job."""
        with self._lock:
            active = self._active
        if active is not None and job_id in (None, active.job.id):
            return active.snapshot()
        return self.library.get_job(job_id)

    def _run_job(self, run: _Run) -> None:
        job = run.job
        job.status = JobStatus.RUNNING
        job.started_at = time.time()
        try:
            self.library.save_job(run.snapshot())
            notes = self._scan(run)
            job.status = JobStatus.COMPLETED
            job.message = "; ".join(notes) or None
        except Exception as exc:
            log.exception("scan %s failed", job.id)
            job.status = JobStatus.FAILED
            job.message = f"{type(exc).__name__}: {exc}"
        finally:
            job.finished_at = time.time()
            try:
                self.library.save_job(run.snapshot())
            except Exception:
                log.exception("could not save final state of scan %s", job.id)
            with self._lock:
                self._active = None
            self.library.db.close_thread_connection()

    def _scan(self, run: _Run) -> list[str]:
        job = run.job
        root = job.root_path
        index = self.library.get_file_index(root)
        seen: set[str] = set()
        walk_errors: list[str] = []
        futures: list[Future[None]] = []

        for path, mtime, size in iter_audio_files(root, walk_errors):
            if self._stop.is_set():
                raise RuntimeError("interrupted: the server is shutting down")
            seen.add(path)
            run.add(discovered=1)
            state = index.get(path)
            if not job.force and state is not None and state.is_current(mtime, size):
                self._progress(run, run.add(skipped=1))
            else:
                futures.append(self._executor.submit(self._analyze_task, run, path))

        wait(futures)
        if self._stop.is_set():
            raise RuntimeError("interrupted: the server is shutting down")

        notes: list[str] = []
        if walk_errors:
            notes.append(f"{len(walk_errors)} folder(s) could not be read, e.g. {walk_errors[0]}")
        if job.prune:
            stale = [p for p in index if p not in seen]
            if walk_errors:
                if stale:
                    notes.append("pruning skipped because some folders could not be read")
            elif stale and not seen:
                # An unmounted volume looks like an empty folder; do not wipe the index for it.
                notes.append("pruning skipped: no audio files found, but the library has entries")
            elif stale:
                removed = self.library.delete_paths(stale)
                self._progress(run, run.add(removed=removed))
        return notes

    def _progress(self, run: _Run, snapshot: ScanJob | None) -> None:
        if snapshot is not None:
            try:
                self.library.save_job(snapshot)
            except Exception:
                log.exception("could not persist progress of scan %s", snapshot.id)

    def _analyze_task(self, run: _Run, path: str) -> None:
        if self._stop.is_set():
            return
        try:
            outcome = self._process(path)
        except Exception:  # keep the pool alive whatever happens to one file
            log.exception("failed to process %s", path)
            outcome = Outcome.FAILED
        key = "analyzed" if outcome is Outcome.ANALYZED else "failed"
        self._progress(run, run.add(**{key: 1}))

    # -- one file ------------------------------------------------------------

    def _process(self, path: str) -> Outcome:
        """Read, analyze, and upsert one file."""
        try:
            st = os.stat(path)
        except OSError as exc:
            log.warning("skipping %s: %s", path, exc)
            return Outcome.FAILED
        rec = TrackRecord(
            file_path=path, mtime=st.st_mtime_ns, file_size=st.st_size, status=TrackStatus.OK
        )
        file = Path(path)
        try:
            meta = read_metadata(file)
        except Exception as exc:
            self._mark_error(rec, exc)
        else:
            rec.tags = read_tag_info(file, meta)
            rec.bitrate = rec.tags.bitrate
            rec.codec, rec.sample_rate, rec.channels = meta.codec.value, meta.sample_rate, meta.channels
            rec.bit_depth, rec.duration_sec = meta.bits_per_sample, meta.duration_s
            try:
                report = analyze_file(file, include_spectrogram=True)
            except DecoderUnavailableError as exc:
                rec.status, rec.error = TrackStatus.DECODER_UNAVAILABLE, str(exc)[:_MAX_ERROR_CHARS]
            except Exception as exc:
                self._mark_error(rec, exc)
            else:
                rec.report = report
                # The decoder's values override the header's (see open_audio).
                m = report.metadata
                rec.sample_rate, rec.channels, rec.duration_sec = m.sample_rate, m.channels, m.duration_s
                rec.chromaprint = self.chromaprint(path)

        try:
            after = os.stat(path)
        except OSError:
            return Outcome.FAILED
        if (after.st_mtime_ns, after.st_size) != (st.st_mtime_ns, st.st_size):
            # Still being written, or edited mid-analysis. Storing now would
            # pair a stale result with the new stat; the next scan retries.
            log.info("%s changed during analysis; not stored", path)
            return Outcome.FAILED
        self.library.upsert_track(rec)
        return Outcome.ANALYZED if rec.status is TrackStatus.OK else Outcome.FAILED

    @staticmethod
    def _mark_error(rec: TrackRecord, exc: Exception) -> None:
        rec.status = TrackStatus.ERROR
        if isinstance(exc, DspError):
            rec.error = str(exc)[:_MAX_ERROR_CHARS]
        else:
            log.exception("unexpected error analyzing %s", rec.file_path, exc_info=exc)
            rec.error = f"unexpected {type(exc).__name__}: {exc}"[:_MAX_ERROR_CHARS]

    def chromaprint(self, path: str) -> str | None:
        """Acoustic fingerprint via ``fpcalc``; ``None`` when it is not installed."""
        exe = shutil.which("fpcalc") if self.fingerprint else None
        if exe is None:
            return None
        try:
            proc = subprocess.run(
                [exe, "-json", path], capture_output=True, timeout=_FPCALC_TIMEOUT_S, check=False
            )
            if proc.returncode != 0:
                return None
            value = json.loads(proc.stdout).get("fingerprint")
            return value if isinstance(value, str) and value else None
        except (OSError, subprocess.SubprocessError, ValueError):
            log.debug("fpcalc failed for %s", path, exc_info=True)
            return None

    # -- watching ------------------------------------------------------------

    @property
    def watched_roots(self) -> list[str]:
        with self._lock:
            return sorted(self._watches)

    def watch(self, root: str) -> None:
        """Keep the index current for ``root`` until ``unwatch`` or shutdown."""
        root_path = os.path.realpath(os.path.expanduser(root))
        if not os.path.isdir(root_path):
            raise ScanRootError(f"not a directory: {root}")
        with self._lock:
            if root_path in self._watches or self._stop.is_set():
                return
            if self._observer is None:
                self._observer = Observer()
                self._observer.start()
                self._debouncer = threading.Thread(
                    target=self._debounce_loop, name="watch-debounce", daemon=True
                )
                self._debouncer.start()
            handler = _EventHandler(self, root_path)
            self._watches[root_path] = self._observer.schedule(handler, root_path, recursive=True)

    def unwatch(self, root: str) -> None:
        root_path = os.path.realpath(os.path.expanduser(root))
        with self._lock:
            watch = self._watches.pop(root_path, None)
            if watch is not None and self._observer is not None:
                self._observer.unschedule(watch)

    def _schedule(self, watch_root: str, path: str) -> None:
        with self._lock:
            if watch_root in self._watches:
                self._pending[path] = (watch_root, time.monotonic() + self.debounce_s)

    def _debounce_loop(self) -> None:
        while not self._stop.wait(0.2):
            now = time.monotonic()
            with self._lock:
                due = [p for p, (_, deadline) in self._pending.items() if deadline <= now]
                for p in due:
                    del self._pending[p]
            for p in due:
                try:
                    self._executor.submit(self._handle_path, p)
                except RuntimeError:  # executor already shut down
                    return

    def _handle_path(self, path: str) -> None:
        """Bring the index in line with what is on disk at ``path``."""
        if self._stop.is_set():
            return
        try:
            if os.path.isdir(path):
                self._ingest_directory(path)
            elif os.path.isfile(path):
                self._ingest_file(path)
            else:  # deleted, or moved away: drop the file and anything below it
                removed = self.library.delete_paths([path]) + self.library.delete_under(path)
                if removed:
                    log.info("removed %d track(s) for vanished path %s", removed, path)
        except Exception:
            log.exception("watcher failed to handle %s", path)

    def _ingest_file(self, path: str) -> None:
        if not is_audio_name(os.path.basename(path)):
            return
        st = os.stat(path)
        state = self.library.get_file_state(path)
        if state is None or not state.is_current(st.st_mtime_ns, st.st_size):
            self._process(path)

    def _ingest_directory(self, directory: str) -> None:
        index = self.library.get_file_index(directory)
        for path, mtime, size in iter_audio_files(directory):
            if self._stop.is_set():
                return
            state = index.get(path)
            if state is None or not state.is_current(mtime, size):
                self._process(path)

    # -- lifecycle -----------------------------------------------------------

    def shutdown(self) -> None:
        """Stop watching and scanning. In-flight analyses finish; queued ones are dropped."""
        self._stop.set()
        with self._lock:
            observer, self._observer = self._observer, None
            self._watches.clear()
            coordinator = self._coordinator
        if observer is not None:
            observer.stop()
            observer.join(timeout=5)
        self._executor.shutdown(wait=True, cancel_futures=True)
        if coordinator is not None:
            coordinator.join(timeout=30)


class _EventHandler(FileSystemEventHandler):
    def __init__(self, scanner: Scanner, root: str) -> None:
        self._scanner = scanner
        self._root = root

    def on_any_event(self, event: FileSystemEvent) -> None:
        # Our own reads raise "opened"/"closed_no_write" on Linux; ignore them.
        if event.event_type in ("opened", "closed_no_write"):
            return
        for raw in (event.src_path, getattr(event, "dest_path", "")):
            if not raw:
                continue
            path = os.fsdecode(raw)
            if self._is_hidden(path) or _is_build_output(path):
                continue
            if event.is_directory or is_audio_name(os.path.basename(path)):
                self._scanner._schedule(self._root, path)

    def _is_hidden(self, path: str) -> bool:
        try:
            relative = os.path.relpath(path, self._root)
        except ValueError:
            return True
        return any(part.startswith(".") for part in relative.split(os.sep) if part != "..")
