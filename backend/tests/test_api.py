"""API tests: incremental scanning, filtering, reports, safe tag edits, streaming.

Each test builds a small library of synthetic files, runs the real app through
``TestClient`` against a temporary SQLite file, and drives it only over HTTP.
Real analysis runs (no mocks) except where a test injects a fault.
"""
from __future__ import annotations

import base64
import json
import os
import shutil
import sqlite3
import threading
import time
from io import BytesIO
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient
from mutagen.flac import FLAC, Picture
from mutagen.id3 import TALB, TCON, TIT2, TPE1, TPE2, TRCK
from mutagen.mp4 import MP4
from mutagen.wave import WAVE
from PIL import Image

import backend.db.scanner as scanner_mod
import backend.db.tagger as tagger_mod
from backend.api.app import create_app
from backend.api.pcm_stream import pcm_source
from backend.db import Database, Library, Scanner
from backend.db.database import _SCHEMA
from backend.db.models import Cover
from backend.db.tags import audio_payload_digest
from backend.dsp import DecoderUnavailableError, analyze_file
from backend.tests import signals as sig
from backend.tests.test_reader import _box, _build_mp4

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
)
RATE = 44100
SECONDS = 5  # long enough for the transcode detector to find 5+ segments

# ---------------------------------------------------------------------------
# Fixtures and helpers
# ---------------------------------------------------------------------------


def _dynamic(seed: int) -> np.ndarray:
    """Quiet stereo noise with loud bursts: a high DR score."""
    x = sig.white_noise(SECONDS, RATE, rms_dbfs=-32, seed=seed, channels=2)
    for start in range(0, x.shape[0] - 4000, RATE):
        x[start : start + 4000] *= 20.0
    return np.clip(x, -0.99, 0.99)


def build_library(root: Path) -> None:
    """Five valid files with distinct properties, plus files the scanner must ignore."""
    (root / "rock").mkdir(parents=True)
    (root / "jazz").mkdir()
    (root / ".hidden").mkdir()

    # rock/a.flac: 16-bit/44.1 kHz, high dynamic range, cover art, combined "3/12" track tag
    path = root / "rock" / "a.flac"
    sig.write_pcm(path, sig.quantize(_dynamic(1), 16), 16, RATE, "FLAC")
    flac = FLAC(str(path))
    flac.update(
        title="Alpha", artist="Band", album="First", albumartist="Band",
        date="2001", tracknumber="3/12", discnumber="1", genre="Rock",
    )  # fmt: skip
    pic = Picture()
    pic.type, pic.mime, pic.data = 3, "image/png", PNG
    flac.add_picture(pic)
    flac.save()

    # rock/b.flac: 24-bit/96 kHz
    path = root / "rock" / "b.flac"
    x = sig.white_noise(4, 96000, rms_dbfs=-20, seed=2, channels=2)
    sig.write_pcm(path, sig.quantize(x, 24), 24, 96000, "FLAC")
    flac = FLAC(str(path))
    flac.update(title="Bravo", artist="Band", album="First", albumartist="Band", tracknumber="4")
    flac.save()

    # jazz/c.wav: 16-bit sine, low crest factor, ID3v2.3 tags
    path = root / "jazz" / "c.wav"
    tone = sig.sine(1000, 0.5, SECONDS, RATE)
    sig.write_pcm(path, sig.quantize(tone, 16), 16, RATE, "WAV")
    wav = WAVE(str(path))
    wav.add_tags()
    wav.tags.add(TIT2(encoding=3, text=["Charlie"]))
    wav.tags.add(TPE1(encoding=3, text=["Trio"]))
    wav.tags.add(TALB(encoding=3, text=["Blue"]))
    wav.tags.add(TPE2(encoding=3, text=["Trio"]))
    wav.tags.add(TCON(encoding=3, text=["Jazz"]))
    wav.tags.add(TRCK(encoding=3, text=["1/9"]))
    wav.save(v2_version=3)

    # jazz/d.flac: noise low-passed at 16 kHz, like a transcoded MP3
    path = root / "jazz" / "d.flac"
    x = sig.brickwall_lowpass(sig.white_noise(SECONDS, RATE, rms_dbfs=-20, seed=3), RATE, 16000)
    sig.write_pcm(path, sig.quantize(x, 16), 16, RATE, "FLAC")
    flac = FLAC(str(path))
    flac.update(title="Delta", artist="Trio", album="Blue", albumartist="Trio")
    flac.save()

    # jazz/e.caf: ALAC, mono, no tags
    x = sig.white_noise(SECONDS, RATE, rms_dbfs=-25, seed=4)
    sig.write_pcm(root / "jazz" / "e.caf", sig.quantize(x, 16), 16, RATE, "CAF")

    # Ignored: AppleDouble fork, hidden folder, non-audio files.
    (root / "rock" / "._a.flac").write_bytes(b"\x00\x05\x16\x07" + bytes(60))
    (root / ".hidden" / "x.flac").write_bytes((root / "rock" / "a.flac").read_bytes())
    (root / "notes.txt").write_text("not audio")
    (root / "rock" / "cover.jpg").write_bytes(b"\xff\xd8\xff")


@pytest.fixture(scope="module")
def library_template(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("template") / "music"
    build_library(root)
    return root


@pytest.fixture
def music(tmp_path: Path, library_template: Path) -> Path:
    dest = (tmp_path / "music").resolve()
    shutil.copytree(library_template, dest)
    return dest


@pytest.fixture
def client(tmp_path: Path):
    app = create_app(tmp_path / "state" / "library.db", workers=2, fingerprint=False, debounce_s=0.3)
    with TestClient(app) as c:
        yield c


@pytest.fixture
def analyze_calls(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """File names passed to ``analyze_file``, in call order."""
    calls: list[str] = []
    real = scanner_mod.analyze_file

    def counting(path, **kwargs):
        calls.append(Path(path).name)
        return real(path, **kwargs)

    monkeypatch.setattr(scanner_mod, "analyze_file", counting)
    return calls


def wait_for_job(client: TestClient, timeout: float = 90.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        job = client.get("/api/scan/status").json()["job"]
        if job and job["status"] in ("completed", "failed"):
            return job
        time.sleep(0.05)
    raise AssertionError("scan did not finish in time")


def scan(client: TestClient, root: Path, **options) -> dict:
    response = client.post("/api/scan", json={"path": str(root), **options})
    assert response.status_code == 202, response.text
    return wait_for_job(client)


def tracks(client: TestClient, query: str = "") -> dict[str, dict]:
    """Tracks by file name."""
    response = client.get(f"/api/tracks?limit=1000&{query}")
    assert response.status_code == 200, response.text
    return {Path(t["file_path"]).name: t for t in response.json()["items"]}


@pytest.fixture
def scanned(client: TestClient, music: Path) -> dict[str, dict]:
    job = scan(client, music)
    assert job["status"] == "completed" and job["failed"] == 0, job
    return tracks(client)


def pcm(path: Path) -> np.ndarray:
    data, _ = sf.read(str(path), dtype="int32", always_2d=True)
    return data


# ---------------------------------------------------------------------------
# Scanning and incremental rescans
# ---------------------------------------------------------------------------


def test_initial_scan_indexes_audio_files_and_ignores_the_rest(client, music):
    job = scan(client, music)
    assert job["status"] == "completed"
    assert (job["discovered"], job["analyzed"], job["skipped"], job["failed"]) == (5, 5, 0, 0)
    assert job["processed"] == job["discovered"]
    assert set(tracks(client)) == {"a.flac", "b.flac", "c.wav", "d.flac", "e.caf"}


def test_scan_extracts_file_facts_and_tags(client, music):
    scan(client, music)
    t = tracks(client)
    a = t["a.flac"]
    assert (a["codec"], a["sample_rate"], a["bit_depth"], a["channels"]) == ("FLAC", 44100, 16, 2)
    assert a["duration_sec"] == pytest.approx(SECONDS)
    assert a["file_size"] == (music / "rock" / "a.flac").stat().st_size
    assert a["bitrate"] > 0
    assert (a["title"], a["artist"], a["album"], a["genre"], a["year"]) == (
        "Alpha", "Band", "First", "Rock", 2001,
    )  # fmt: skip
    assert (a["track_number"], a["track_total"], a["disc_number"]) == (3, 12, 1)
    assert (t["b.flac"]["bit_depth"], t["b.flac"]["sample_rate"]) == (24, 96000)
    assert t["c.wav"]["codec"] == "PCM" and t["c.wav"]["title"] == "Charlie"
    assert (t["c.wav"]["track_number"], t["c.wav"]["track_total"]) == (1, 9)
    assert t["e.caf"]["codec"] == "ALAC" and t["e.caf"]["title"] is None
    assert a["md5_status"] == "MATCH"


def test_rescan_skips_unchanged_files(client, music, analyze_calls):
    scan(client, music)
    assert sorted(analyze_calls) == ["a.flac", "b.flac", "c.wav", "d.flac", "e.caf"]
    before = tracks(client)
    analyze_calls.clear()

    job = scan(client, music)

    assert (job["analyzed"], job["skipped"], job["discovered"]) == (0, 5, 5)
    assert analyze_calls == []
    after = tracks(client)
    assert {k: v["id"] for k, v in after.items()} == {k: v["id"] for k, v in before.items()}
    assert {k: v["scanned_at"] for k, v in after.items()} == {
        k: v["scanned_at"] for k, v in before.items()
    }


def test_rescan_reanalyzes_only_a_file_whose_mtime_changed(client, music, analyze_calls):
    scan(client, music)
    before = tracks(client)
    analyze_calls.clear()
    target = music / "jazz" / "d.flac"
    st = target.stat()
    os.utime(target, ns=(st.st_atime_ns, st.st_mtime_ns + 5_000_000_000))

    job = scan(client, music)

    assert analyze_calls == ["d.flac"]
    assert (job["analyzed"], job["skipped"]) == (1, 4)
    after = tracks(client)
    assert after["d.flac"]["id"] == before["d.flac"]["id"]  # updated in place
    assert after["d.flac"]["scanned_at"] > before["d.flac"]["scanned_at"]


def test_rescan_reanalyzes_a_file_whose_size_changed_with_same_mtime(client, music, analyze_calls):
    scan(client, music)
    analyze_calls.clear()
    target = music / "rock" / "b.flac"
    st = target.stat()
    with open(target, "ab") as f:
        f.write(b"\x00" * 16)  # trailing padding: still a valid FLAC, but a different size
    os.utime(target, ns=(st.st_atime_ns, st.st_mtime_ns))

    scan(client, music)

    assert analyze_calls == ["b.flac"]


def test_rescan_adds_new_files_and_prunes_deleted_ones(client, music, analyze_calls):
    scan(client, music)
    analyze_calls.clear()
    (music / "jazz" / "c.wav").unlink()
    x = sig.white_noise(SECONDS, RATE, rms_dbfs=-22, seed=9)
    sig.write_pcm(music / "rock" / "new.wav", sig.quantize(x, 16), 16, RATE, "WAV")

    job = scan(client, music)

    assert analyze_calls == ["new.wav"]
    assert (job["analyzed"], job["skipped"], job["removed"]) == (1, 4, 1)
    assert set(tracks(client)) == {"a.flac", "b.flac", "d.flac", "e.caf", "new.wav"}


def test_prune_can_be_disabled(client, music):
    scan(client, music)
    (music / "jazz" / "c.wav").unlink()
    job = scan(client, music, prune=False)
    assert job["removed"] == 0
    assert "c.wav" in tracks(client)


def test_prune_is_skipped_when_the_root_looks_empty(client, music):
    """An unmounted volume is an empty folder; it must not wipe the index."""
    scan(client, music)
    for p in list(music.rglob("*")):
        if p.is_file():
            p.unlink()
    job = scan(client, music)
    assert job["status"] == "completed" and job["removed"] == 0
    assert "pruning skipped" in job["message"]
    assert len(tracks(client)) == 5


def test_force_rescan_reanalyzes_every_file(client, music, analyze_calls):
    scan(client, music)
    analyze_calls.clear()
    job = scan(client, music, force=True)
    assert job["analyzed"] == 5 and len(analyze_calls) == 5


def test_undecodable_file_is_recorded_once_and_does_not_stop_the_scan(client, music, analyze_calls):
    bad = music / "rock" / "broken.flac"
    bad.write_bytes(b"fLaC" + bytes(60))

    job = scan(client, music)

    assert (job["analyzed"], job["failed"], job["status"]) == (5, 1, "completed")
    t = tracks(client)["broken.flac"]
    assert t["status"] == "error" and "broken.flac" in t["error"]
    assert t["dr_score"] is None
    report = client.get(f"/api/tracks/{t['id']}/report")
    assert report.status_code == 404 and "broken.flac" in report.json()["detail"]

    analyze_calls.clear()
    job = scan(client, music)
    assert (job["skipped"], job["failed"], job["analyzed"]) == (6, 0, 0)  # error is remembered


def test_transient_decoder_failure_is_retried_on_the_next_scan(client, music, monkeypatch):
    real = scanner_mod.analyze_file

    def no_ffmpeg(path, **kwargs):
        raise DecoderUnavailableError("ffmpeg is required")

    monkeypatch.setattr(scanner_mod, "analyze_file", no_ffmpeg)
    job = scan(client, music)
    assert job["failed"] == 5
    t = tracks(client)["a.flac"]
    assert t["status"] == "decoder_unavailable"
    assert t["sample_rate"] == 44100  # header facts are kept without analysis
    assert t["title"] == "Alpha"

    monkeypatch.setattr(scanner_mod, "analyze_file", real)
    job = scan(client, music)
    assert (job["analyzed"], job["skipped"]) == (5, 0)
    assert tracks(client)["a.flac"]["status"] == "ok"


def test_result_is_not_stored_when_the_file_changes_during_analysis(client, music, monkeypatch):
    real = scanner_mod.analyze_file
    target = music / "jazz" / "c.wav"

    def touching(path, **kwargs):
        report = real(path, **kwargs)
        if Path(path) == target:
            st = target.stat()
            os.utime(target, ns=(st.st_atime_ns, st.st_mtime_ns + 7_000_000_000))
        return report

    monkeypatch.setattr(scanner_mod, "analyze_file", touching)
    job = scan(client, music)
    assert (job["analyzed"], job["failed"]) == (4, 1)
    assert "c.wav" not in tracks(client)

    monkeypatch.setattr(scanner_mod, "analyze_file", real)
    assert scan(client, music)["analyzed"] == 1
    assert "c.wav" in tracks(client)


def test_scan_runs_in_the_background_without_blocking_the_api(client, music, monkeypatch):
    gate = threading.Event()
    entered = threading.Event()
    real = scanner_mod.analyze_file

    def gated(path, **kwargs):
        entered.set()
        assert gate.wait(30), "test never released the gate"
        return real(path, **kwargs)

    monkeypatch.setattr(scanner_mod, "analyze_file", gated)
    try:
        started = time.monotonic()
        assert client.post("/api/scan", json={"path": str(music)}).status_code == 202
        assert time.monotonic() - started < 5
        assert entered.wait(15)

        t0 = time.monotonic()
        assert client.get("/api/tracks").json()["total"] == 0
        status = client.get("/api/scan/status").json()["job"]
        assert time.monotonic() - t0 < 2  # API stays responsive during analysis
        assert status["status"] == "running" and status["discovered"] >= 1

        busy = client.post("/api/scan", json={"path": str(music)})
        assert busy.status_code == 409
        assert busy.json()["detail"]["job"]["id"] == status["id"]
    finally:
        gate.set()
    assert wait_for_job(client)["analyzed"] == 5


def test_failed_initial_save_releases_scanner_and_connections(tmp_path, monkeypatch):
    db = Database(tmp_path / "library.db")
    library = Library(db)
    scanner = Scanner(library)
    save = library.save_job

    def fail_once(job):
        monkeypatch.setattr(library, "save_job", save)
        raise sqlite3.OperationalError("database busy")

    monkeypatch.setattr(library, "save_job", fail_once)
    try:
        for expected in ("failed", "completed", "completed"):
            job = scanner.start_scan(str(tmp_path))
            scanner._coordinator.join(timeout=5)
            assert scanner.get_job(job.id).status == expected
            assert len(db._connections) == 1
    finally:
        scanner.shutdown()
        db.close()


def test_scan_request_validation(client, tmp_path):
    assert client.post("/api/scan", json={"path": str(tmp_path / "missing")}).status_code == 400
    assert client.post("/api/scan", json={"path": str(tmp_path / "state" / "library.db")}).status_code == 400
    assert client.post("/api/scan", json={}).status_code == 422
    assert client.post("/api/scan", json={"path": "/", "bogus": 1}).status_code == 422
    assert client.get("/api/scan/status?job_id=999").status_code == 404
    assert client.get("/api/scan/status").json() == {"job": None, "watching": []}


def test_status_can_be_streamed_as_server_sent_events(client, music):
    assert client.post("/api/scan", json={"path": str(music)}).status_code == 202
    events = []
    with client.stream("GET", "/api/scan/status?stream=true") as response:
        assert response.headers["content-type"].startswith("text/event-stream")
        for line in response.iter_lines():
            if line.startswith("data: "):
                events.append(json.loads(line[6:]))
    assert events, "no events received"
    last = events[-1]["job"]
    assert last["status"] == "completed" and last["analyzed"] == 5
    counts = [e["job"]["processed"] for e in events]
    assert counts == sorted(counts)


def _wait_until(predicate, timeout=20.0, what="condition"):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.1)
    raise AssertionError(f"timed out waiting for {what}")


def test_watcher_indexes_new_files_and_drops_deleted_ones(client, music):
    fixtures = music / "frontend/src-tauri/target/audio-test"
    fixtures.mkdir(parents=True)
    shutil.copyfile(music / "rock/a.flac", fixtures / "sample16.flac")
    scan(client, music, watch=True)
    assert "sample16.flac" not in tracks(client)
    assert client.get("/api/scan/status").json()["watching"] == [str(music)]

    shutil.copyfile(music / "rock/a.flac", fixtures / "sample24.flac")
    x = sig.white_noise(SECONDS, RATE, rms_dbfs=-22, seed=11)
    sig.write_pcm(music / "rock" / "sample16.flac", sig.quantize(x, 16), 16, RATE, "FLAC")
    _wait_until(lambda: "sample16.flac" in tracks(client), what="new file to be indexed")
    assert tracks(client)["sample16.flac"]["status"] == "ok"

    (music / "jazz" / "d.flac").unlink()
    _wait_until(lambda: "d.flac" not in tracks(client), what="deleted file to be removed")

    shutil.rmtree(music / "rock")
    _wait_until(lambda: not {"a.flac", "b.flac", "sample16.flac"} & set(tracks(client)), what="folder removal")
    assert "sample24.flac" not in tracks(client)


# ---------------------------------------------------------------------------
# Listing: pagination, sorting, filtering
# ---------------------------------------------------------------------------


def test_health_uses_album_art_and_distinguishes_audio_matches(client, music):
    shutil.copyfile(music / "rock/a.flac", music / "copy.flac")
    shutil.copyfile(music / "jazz/c.wav", music / "copy.wav")
    scan(client, music)
    ids = {name: row["id"] for name, row in tracks(client).items()}
    with client.app.state.lossless.db.write() as conn:
        conn.execute("UPDATE tracks SET chromaprint = 'same' WHERE id IN (?, ?)", (ids["a.flac"], ids["copy.flac"]))
        conn.execute("UPDATE tracks SET chromaprint = 'intro' WHERE id IN (?, ?, ?)",
                     (ids["c.wav"], ids["d.flac"], ids["b.flac"]))
        conn.execute("UPDATE tracks SET duration_sec = 200 WHERE id = ?", (ids["b.flac"],))
    result = client.get("/api/library/health")
    assert result.status_code == 200
    data = result.json()
    # b.flac has no embedded art but shares its album's cover with a.flac.
    assert set(data["missing_artwork"]) == {ids[name] for name in ("c.wav", "copy.wav", "d.flac", "e.caf")}
    assert len(data["duplicates"]) == 3
    assert {group["match"]: set(group["track_ids"]) for group in data["duplicates"]} == {
        "pcm": {ids["a.flac"], ids["copy.flac"]},
        "chromaprint": {ids["c.wav"], ids["d.flac"]},
        "analysis": {ids["c.wav"], ids["copy.wav"]},
    }
    with client.app.state.lossless.db.write() as conn:
        conn.execute("UPDATE tracks SET status = 'error' WHERE id = ?", (ids["copy.flac"],))
    assert len(client.get("/api/library/health").json()["duplicates"]) == 2


def test_pagination_covers_every_track_exactly_once(scanned, client):
    seen = []
    for offset in (0, 2, 4):
        page = client.get(f"/api/tracks?sort=title&limit=2&offset={offset}").json()
        assert (page["total"], page["limit"], page["offset"]) == (5, 2, offset)
        seen += [t["title"] for t in page["items"]]
    assert seen[:4] == ["Alpha", "Bravo", "Charlie", "Delta"]  # case-insensitive title order
    assert seen[4] is None  # e.caf has no title and sorts last
    assert client.get("/api/tracks?offset=50").json() == {"total": 5, "limit": 100, "offset": 50, "items": []}


@pytest.mark.parametrize("key", ["sample_rate", "dr_score", "integrated_lufs", "duration_sec", "file_size"])
def test_sorting_orders_rows_and_keeps_missing_values_last_in_both_directions(client, music, key):
    (music / "rock" / "broken.flac").write_bytes(b"fLaC" + bytes(60))
    scan(client, music)
    for order in ("asc", "desc"):
        items = client.get(f"/api/tracks?sort={key}&order={order}").json()["items"]
        values = [t[key] for t in items]
        present = [v for v in values if v is not None]
        assert present == sorted(present, reverse=order == "desc")
        if key in ("dr_score", "integrated_lufs"):  # the broken file has no analysis
            assert values[-1] is None and values.count(None) == 1
        assert [t["id"] for t in items] != []


def test_sort_is_stable_for_equal_values(scanned, client):
    ids = [t["id"] for t in client.get("/api/tracks?sort=bit_depth").json()["items"]]
    sixteen = [t["id"] for t in client.get("/api/tracks?sort=bit_depth").json()["items"] if t["bit_depth"] == 16]
    assert sixteen == sorted(sixteen)
    assert len(ids) == 5


def test_filter_by_sample_rate_bit_depth_and_codec(scanned, client):
    assert set(tracks(client, "sample_rate=96000")) == {"b.flac"}
    assert set(tracks(client, "sample_rate=44100")) == {"a.flac", "c.wav", "d.flac", "e.caf"}
    assert set(tracks(client, "sample_rate=96000&sample_rate=48000")) == {"b.flac"}
    assert set(tracks(client, "bit_depth=24")) == {"b.flac"}
    assert set(tracks(client, "bit_depth=16&bit_depth=24")) == set(scanned)
    assert set(tracks(client, "codec=ALAC")) == {"e.caf"}
    assert set(tracks(client, "codec=PCM")) == {"c.wav"}
    assert set(tracks(client, "codec=FLAC")) == {"a.flac", "b.flac", "d.flac"}
    assert set(tracks(client, "codec=FLAC&codec=ALAC")) == {"a.flac", "b.flac", "d.flac", "e.caf"}
    assert set(tracks(client, "codec=FLAC&bit_depth=16&sample_rate=44100")) == {"a.flac", "d.flac"}
    assert client.get("/api/tracks?sample_rate=11111").json()["total"] == 0


def test_filter_by_dr_score_range_is_inclusive(scanned, client):
    scores = {name: t["dr_score"] for name, t in scanned.items()}
    assert len(set(scores.values())) >= 3, f"fixture needs varied DR scores, got {scores}"
    lo, hi = sorted(set(scores.values()))[:2]

    for query, keep in (
        (f"dr_min={hi}", lambda s: s >= hi),
        (f"dr_max={lo}", lambda s: s <= lo),
        (f"dr_min={lo}&dr_max={hi}", lambda s: lo <= s <= hi),
        (f"dr_min={hi}&dr_max={hi}", lambda s: s == hi),
    ):
        expected = {n for n, s in scores.items() if s is not None and keep(s)}
        assert set(tracks(client, query)) == expected, query
    assert set(tracks(client, "dr_min=1000")) == set()
    assert client.get("/api/tracks?dr_min=9&dr_max=3").status_code == 422


def test_filter_by_transcode_verdict(scanned, client):
    verdicts = {name: t["transcode_verdict"] for name, t in scanned.items()}
    assert verdicts["a.flac"] == "AUTHENTIC_LOSSLESS"
    assert verdicts["d.flac"] in ("LOSSY_SOURCE", "SUSPECTED_TRANSCODE")
    for verdict in set(verdicts.values()):
        assert set(tracks(client, f"verdict={verdict}")) == {n for n, v in verdicts.items() if v == verdict}
    both = {"AUTHENTIC_LOSSLESS", verdicts["d.flac"]}
    expected = {n for n, v in verdicts.items() if v in both}
    assert set(tracks(client, "&".join(f"verdict={v}" for v in both))) == expected
    suspicious = tracks(client, "verdict=LOSSY_SOURCE&verdict=SUSPECTED_TRANSCODE")
    assert "d.flac" in suspicious and "a.flac" not in suspicious


def test_filters_that_need_analysis_exclude_unanalyzed_tracks(client, music):
    (music / "rock" / "broken.flac").write_bytes(b"fLaC" + bytes(60))
    scan(client, music)
    assert "broken.flac" in tracks(client)
    assert "broken.flac" not in tracks(client, "dr_min=0")
    assert "broken.flac" not in tracks(client, "verdict=AUTHENTIC_LOSSLESS")


@pytest.mark.parametrize(
    "query",
    ["sort=bogus", "order=sideways", "codec=MP3", "verdict=MAYBE", "limit=0", "limit=100000", "offset=-1", "sample_rate=abc"],
)
def test_invalid_list_parameters_are_rejected(client, query):
    assert client.get(f"/api/tracks?{query}").status_code == 422


def test_sort_values_are_never_interpolated_into_sql(scanned, client):
    r = client.get("/api/tracks", params={"sort": "id; DROP TABLE tracks; --"})
    assert r.status_code == 422
    assert client.get("/api/tracks").json()["total"] == 5


# ---------------------------------------------------------------------------
# Reports and spectrograms
# ---------------------------------------------------------------------------


def test_stored_report_equals_the_engine_output_for_every_track(scanned, client, music):
    for name, t in scanned.items():
        path = next(music.rglob(name))
        expected = analyze_file(path).to_dict()
        assert expected["spectrogram"] is None
        got = client.get(f"/api/tracks/{t['id']}/report")
        assert got.status_code == 200
        assert got.json() == json.loads(json.dumps(expected, allow_nan=False)), name


def test_stored_spectrogram_equals_the_engine_output(scanned, client, music):
    t = scanned["a.flac"]
    expected = analyze_file(music / "rock" / "a.flac", include_spectrogram=True).to_dict()["spectrogram"]
    got = client.get(f"/api/tracks/{t['id']}/spectrogram")
    assert got.status_code == 200
    body = got.json()
    assert body == expected
    rows, cols = body["shape"]
    assert len(body["freq_edges_hz"]) == rows + 1 and len(body["time_edges_s"]) == cols + 1
    assert len(base64.b64decode(body["data"])) == rows * cols


def test_report_and_spectrogram_404s(scanned, client, music):
    assert client.get("/api/tracks/9999/report").status_code == 404
    assert client.get("/api/tracks/9999/spectrogram").status_code == 404
    assert client.get("/api/tracks/9999/stream").status_code == 404
    assert client.get("/api/tracks/abc/report").status_code == 422


def test_report_is_replaced_when_a_file_is_rescanned(client, music):
    scan(client, music)
    target = music / "jazz" / "c.wav"
    before = client.get(f"/api/tracks/{tracks(client)['c.wav']['id']}/report").json()
    x = sig.white_noise(SECONDS, RATE, rms_dbfs=-10, seed=5)
    sig.write_pcm(target, sig.quantize(x, 16), 16, RATE, "WAV")

    scan(client, music)

    t = tracks(client)["c.wav"]
    after = client.get(f"/api/tracks/{t['id']}/report").json()
    assert after["loudness"]["integrated_lufs"] != before["loudness"]["integrated_lufs"]
    assert after == json.loads(json.dumps(analyze_file(target).to_dict()))
    with sqlite3.connect(client.app.state.lossless.db.path) as conn:
        assert conn.execute("SELECT COUNT(*) FROM analysis_reports").fetchone()[0] == 5


# ---------------------------------------------------------------------------
# Safe metadata edits
# ---------------------------------------------------------------------------


def patch_tags(client, ids, **tags):
    response = client.patch("/api/tracks/batch-tags", json={"track_ids": ids, "tags": tags})
    assert response.status_code == 200, response.text
    return response.json()


def test_flac_tags_change_and_pcm_is_bit_identical(scanned, client, music, analyze_calls):
    path = music / "rock" / "a.flac"
    pcm_before, digest_before = pcm(path), audio_payload_digest(path)
    t = scanned["a.flac"]
    analyze_calls.clear()

    body = patch_tags(
        client, [t["id"]], title="Alpha II", artist="Other Band", date="1999-05", track_total=15, genre=None,
    )

    assert body == {"updated": 1, "failed": 0, "results": [{"track_id": t["id"], "ok": True, "error": None}]}
    tags = FLAC(str(path))
    assert tags["title"] == ["Alpha II"] and tags["artist"] == ["Other Band"]
    assert tags["date"] == ["1999-05"] and "genre" not in tags
    assert tags["tracknumber"] == ["3"] and tags["tracktotal"] == ["15"]  # "3/12" split, number kept
    assert tags["album"] == ["First"]  # untouched field survives
    assert FLAC(str(path)).pictures[0].data == PNG
    assert np.array_equal(pcm(path), pcm_before)
    assert audio_payload_digest(path) == digest_before
    assert sf.info(str(path)).frames == SECONDS * RATE

    row = tracks(client)["a.flac"]
    assert row["id"] == t["id"]
    assert (row["title"], row["artist"], row["genre"], row["year"]) == ("Alpha II", "Other Band", None, 1999)
    assert (row["track_number"], row["track_total"]) == (3, 15)
    report = client.get(f"/api/tracks/{t['id']}/report").json()
    assert report["metadata"]["tags"]["title"] == ["Alpha II"]
    assert report["metadata"]["file_size_bytes"] == path.stat().st_size

    # The database holds the new stat, so a rescan neither re-analyzes nor reverts it.
    job = scan(client, music)
    assert job["analyzed"] == 0 and job["skipped"] == 5 and analyze_calls == []
    assert tracks(client)["a.flac"]["title"] == "Alpha II"
    assert not list(path.parent.glob(".lstudio-*"))


def test_wav_id3_tags_change_keep_version_and_audio(scanned, client, music):
    path = music / "jazz" / "c.wav"
    pcm_before, digest_before = pcm(path), audio_payload_digest(path)

    body = patch_tags(client, [scanned["c.wav"]["id"]], title="Charlie 2", genre=None, track_number=2, disc_number=1)

    assert body["updated"] == 1, body
    wav = WAVE(str(path))
    assert str(wav.tags["TIT2"]) == "Charlie 2" and "TCON" not in wav.tags
    assert str(wav.tags["TRCK"]) == "2/9" and str(wav.tags["TPOS"]) == "1"
    assert wav.tags.version[:2] == (2, 3)
    assert np.array_equal(pcm(path), pcm_before)
    assert audio_payload_digest(path) == digest_before
    row = tracks(client)["c.wav"]
    assert (row["title"], row["genre"], row["track_number"], row["track_total"]) == ("Charlie 2", None, 2, 9)


def test_batch_edit_applies_to_many_files_and_regroups_albums(scanned, client, music):
    assert scanned["a.flac"]["album_id"] == scanned["b.flac"]["album_id"] is not None
    old_album = scanned["a.flac"]["album_id"]
    ids = [scanned["a.flac"]["id"], scanned["b.flac"]["id"], scanned["d.flac"]["id"]]

    body = patch_tags(client, ids + ids, album="Compilation", album_artist="Various")

    assert (body["updated"], body["failed"]) == (3, 0)  # duplicate ids collapse
    t = tracks(client)
    assert {t[n]["album"] for n in ("a.flac", "b.flac", "d.flac")} == {"Compilation"}
    assert len({t[n]["album_id"] for n in ("a.flac", "b.flac", "d.flac")}) == 1
    assert t["a.flac"]["album_id"] != old_album
    assert client.get(f"/api/albums/{old_album}/cover").status_code == 404  # empty album was dropped
    assert client.get(f"/api/albums/{t['a.flac']['album_id']}/cover").status_code == 200
    for rel in ("rock/a.flac", "rock/b.flac", "jazz/d.flac"):
        assert FLAC(str(music / rel))["albumartist"] == ["Various"]


def test_removing_a_field_with_null_and_setting_it_again(scanned, client, music):
    tid = scanned["b.flac"]["id"]
    patch_tags(client, [tid], album=None, album_artist=None)
    row = tracks(client)["b.flac"]
    assert row["album"] is None and row["album_id"] is None
    assert "album" not in FLAC(str(music / "rock" / "b.flac"))
    patch_tags(client, [tid], album="Back Again")
    assert tracks(client)["b.flac"]["album"] == "Back Again"


def test_mp4_tags_change_without_touching_the_mdat_payload(client, tmp_path):
    root = tmp_path / "m4a"
    root.mkdir()
    path = root / "song.m4a"
    _build_mp4(path, bits=16, channels=2, rate=44100, frames=1000)
    mdat_payload = os.urandom(4096)
    with open(path, "ab") as f:
        f.write(_box(b"mdat", mdat_payload))
    digest_before = audio_payload_digest(path)
    scan(client, root)  # no decoder for this file: the row exists, analysis is pending
    t = tracks(client)["song.m4a"]
    assert t["status"] in ("decoder_unavailable", "error") and t["sample_rate"] in (44100, None)

    body = patch_tags(client, [t["id"]], title="Song", artist="Me", track_number=3, track_total=12, date="2020")

    assert body["updated"] == 1, body
    tags = MP4(str(path)).tags
    assert tags["\xa9nam"] == ["Song"] and tags["\xa9ART"] == ["Me"] and tags["\xa9day"] == ["2020"]
    assert tags["trkn"] == [(3, 12)]
    assert audio_payload_digest(path) == digest_before
    assert mdat_payload in path.read_bytes()
    if tracks(client)["song.m4a"]["status"] == "decoder_unavailable":
        assert tracks(client)["song.m4a"]["title"] == "Song"


def test_a_corrupted_working_copy_never_replaces_the_original(scanned, client, music, monkeypatch):
    path = music / "rock" / "a.flac"
    original = path.read_bytes()
    real_write = tagger_mod.write_tags_in_place

    def damaging(scratch, updates, current):
        real_write(scratch, updates, current)
        with open(scratch, "r+b") as f:  # flip bytes inside the audio frames
            f.seek(-200, 2)
            f.write(b"\xde\xad\xbe\xef")

    monkeypatch.setattr(tagger_mod, "write_tags_in_place", damaging)
    body = patch_tags(client, [scanned["a.flac"]["id"]], title="Should Not Land")

    assert (body["updated"], body["failed"]) == (0, 1)
    assert "audio data would have changed" in body["results"][0]["error"]
    assert path.read_bytes() == original
    assert not list(path.parent.glob(".lstudio-*"))
    assert tracks(client)["a.flac"]["title"] == "Alpha"


def test_tags_that_do_not_read_back_as_written_are_rejected(scanned, client, music, monkeypatch):
    path = music / "rock" / "b.flac"
    original = path.read_bytes()
    monkeypatch.setattr(tagger_mod, "write_tags_in_place", lambda scratch, updates, current: None)

    body = patch_tags(client, [scanned["b.flac"]["id"]], title="Never Written")

    assert body["failed"] == 1 and "did not read back as written" in body["results"][0]["error"]
    assert path.read_bytes() == original


def test_concurrent_edit_survives_copy_verification(scanned, client, music, monkeypatch):
    path = music / "rock" / "a.flac"
    write = tagger_mod.write_tags_in_place

    def external_edit(*args):
        write(*args)
        audio = FLAC(path)
        audio["artist"] = "External"
        audio.save()

    monkeypatch.setattr(tagger_mod, "write_tags_in_place", external_edit)
    result = patch_tags(client, [scanned["a.flac"]["id"]], title="New")
    assert result["failed"] == 1
    assert FLAC(path)["artist"] == ["External"]
    assert FLAC(path)["title"] == ["Alpha"]


def test_tag_edit_preserves_symlinks(client, music):
    link = music / "link.flac"
    link.symlink_to(music / "rock" / "a.flac")
    scan(client, music)
    result = patch_tags(client, [tracks(client)["link.flac"]["id"]], title="New")
    assert result["failed"] == 1 and link.is_symlink()
    assert FLAC(link)["title"] == ["Alpha"]


def test_embedded_word_timing_and_joined_lines(scanned, client, music):
    path = music / "rock" / "a.flac"
    raw = "\ufeff[00:02.500]<00:02.50>First <00:02.90>line<00:03.00>[00:04.10]Second\\n[00:06.25] [00:09.25]Repeat"
    audio = FLAC(path)
    audio["LYRICS"] = "Plain alternative"
    audio["SYNCEDLYRICS"] = raw
    audio.save()
    response = client.get(f"/api/tracks/{scanned['a.flac']['id']}/lyrics")
    assert response.status_code == 200
    lyrics = response.json()["lyrics"]
    assert lyrics["text"] == raw and lyrics["kind"] == "synced"
    assert lyrics["lines"] == [
        {"time_s": 2.5, "text": "First line"},
        {"time_s": 4.1, "text": "Second"},
        {"time_s": 6.25, "text": "Repeat"},
        {"time_s": 9.25, "text": "Repeat"},
    ]


def test_missing_lyrics_file_returns_404(scanned, client, music):
    (music / "rock" / "a.flac").unlink()
    assert client.put(f"/api/tracks/{scanned['a.flac']['id']}/lyrics", json={"text": "line"}).status_code == 404


def test_edit_is_refused_when_the_file_changed_since_the_scan(scanned, client, music):
    path = music / "rock" / "a.flac"
    st = path.stat()
    os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 3_000_000_000))
    original = path.read_bytes()

    body = patch_tags(client, [scanned["a.flac"]["id"]], title="Nope")

    assert body["failed"] == 1 and "changed on disk" in body["results"][0]["error"]
    assert path.read_bytes() == original


def test_one_bad_track_does_not_block_the_rest_of_the_batch(scanned, client, music):
    (music / "jazz" / "d.flac").unlink()
    ids = [scanned["a.flac"]["id"], 424242, scanned["d.flac"]["id"], scanned["b.flac"]["id"]]

    body = patch_tags(client, ids, genre="Mixed")

    outcome = {r["track_id"]: r for r in body["results"]}
    assert (body["updated"], body["failed"]) == (2, 2)
    assert outcome[424242]["error"] == "track not found"
    assert "not accessible" in outcome[scanned["d.flac"]["id"]]["error"]
    assert FLAC(str(music / "rock" / "a.flac"))["genre"] == ["Mixed"]
    assert FLAC(str(music / "rock" / "b.flac"))["genre"] == ["Mixed"]


def test_unsupported_container_is_reported_and_left_alone(scanned, client, music):
    path = music / "jazz" / "e.caf"
    original = path.read_bytes()
    body = patch_tags(client, [scanned["e.caf"]["id"]], title="x")
    assert body["failed"] == 1 and "not supported" in body["results"][0]["error"]
    assert path.read_bytes() == original


def test_id3_cannot_store_a_total_without_a_number(scanned, client, music):
    path = music / "jazz" / "c.wav"
    original = path.read_bytes()
    body = patch_tags(client, [scanned["c.wav"]["id"]], track_number=None)  # total 9 would be orphaned
    assert body["failed"] == 1 and "without a track number" in body["results"][0]["error"]
    assert path.read_bytes() == original
    patch_tags(client, [scanned["c.wav"]["id"]], track_number=None, track_total=None)
    assert tracks(client)["c.wav"]["track_number"] is None


@pytest.mark.skipif(os.geteuid() == 0, reason="root ignores file permissions")
def test_read_only_files_are_not_modified(scanned, client, music):
    path = music / "rock" / "a.flac"
    original = path.read_bytes()
    path.chmod(0o444)
    try:
        body = patch_tags(client, [scanned["a.flac"]["id"]], title="Nope")
    finally:
        path.chmod(0o644)
    assert body["failed"] == 1
    assert path.read_bytes() == original
    assert not list(path.parent.glob(".lstudio-*"))


@pytest.mark.parametrize(
    "payload",
    [
        {"track_ids": [1], "tags": {}},
        {"track_ids": [], "tags": {"title": "x"}},
        {"track_ids": [0], "tags": {"title": "x"}},
        {"track_ids": [1], "tags": {"title": ""}},
        {"track_ids": [1], "tags": {"title": "   "}},
        {"track_ids": [1], "tags": {"title": "a\x00b"}},
        {"track_ids": [1], "tags": {"title": "x" * 1001}},
        {"track_ids": [1], "tags": {"date": "last year"}},
        {"track_ids": [1], "tags": {"track_number": 0}},
        {"track_ids": [1], "tags": {"track_number": "three"}},
        {"track_ids": [1], "tags": {"comment": "unsupported field"}},
        {"track_ids": [1], "tags": {"title": "x"}, "extra": True},
        {"track_ids": list(range(1, 1002)), "tags": {"title": "x"}},
        {"tags": {"title": "x"}},
    ],
)
def test_invalid_batch_tag_requests_are_rejected(client, payload):
    assert client.patch("/api/tracks/batch-tags", json=payload).status_code == 422


# ---------------------------------------------------------------------------
# Streaming
# ---------------------------------------------------------------------------


def test_large_flac_falls_back_to_original_stream(monkeypatch, tmp_path):
    from types import SimpleNamespace

    info = SimpleNamespace(format="FLAC", subtype="PCM_24", channels=2, samplerate=192000, frames=192000 * 7200)
    monkeypatch.setattr(sf, "info", lambda path: info)
    assert pcm_source(tmp_path / "long.flac") is None


def test_stream_serves_non_flac_files_unchanged_and_advertises_ranges(scanned, client, music):
    data = (music / "jazz" / "c.wav").read_bytes()
    r = client.get(f"/api/tracks/{scanned['c.wav']['id']}/stream")
    assert r.status_code == 200
    assert r.content == data
    assert r.headers["accept-ranges"] == "bytes"
    assert r.headers["content-type"] == "audio/wav"


@pytest.mark.parametrize(
    ("header", "start", "end"),
    [
        ("bytes=0-99", 0, 99),
        ("bytes=1000-1999", 1000, 1999),
        ("bytes=5000-", 5000, None),
        ("bytes=-512", None, None),
    ],
)
def test_stream_honours_byte_ranges(scanned, client, music, header, start, end):
    data = (music / "jazz" / "c.wav").read_bytes()
    size = len(data)
    if start is None:  # suffix range: the last 512 bytes
        start, end = size - 512, size - 1
    elif end is None:
        end = size - 1
    r = client.get(f"/api/tracks/{scanned['c.wav']['id']}/stream", headers={"Range": header})
    assert r.status_code == 206
    assert r.headers["content-range"] == f"bytes {start}-{end}/{size}"
    assert int(r.headers["content-length"]) == end - start + 1
    assert r.content == data[start : end + 1]


def test_stream_rejects_unsatisfiable_ranges(scanned, client, music):
    size = (music / "jazz" / "c.wav").stat().st_size
    r = client.get(f"/api/tracks/{scanned['c.wav']['id']}/stream", headers={"Range": f"bytes={size + 10}-"})
    assert r.status_code == 416
    assert r.headers["content-range"] == f"bytes */{size}"


# FLAC is decoded to PCM WAV for the player, because WebKit seeks FLAC only approximately.


@pytest.mark.parametrize("name", ["a.flac", "b.flac"])  # 16-bit/44.1 kHz and 24-bit/96 kHz
def test_flac_streams_as_wav_with_the_exact_samples(scanned, client, music, name):
    import io

    import soundfile as sf

    path = music / "rock" / name
    r = client.get(f"/api/tracks/{scanned[name]['id']}/stream")
    assert r.status_code == 200
    assert r.headers["content-type"] == "audio/wav"
    assert r.headers["accept-ranges"] == "bytes"
    assert int(r.headers["content-length"]) == len(r.content)
    served, fs = sf.read(io.BytesIO(r.content), dtype="int32")
    original, fs0 = sf.read(str(path), dtype="int32")
    assert fs == fs0
    assert sf.info(io.BytesIO(r.content)).subtype == sf.info(str(path)).subtype
    np.testing.assert_array_equal(served, original)


@pytest.mark.parametrize("name", ["a.flac", "b.flac"])
def test_flac_wav_ranges_are_slices_of_the_whole_stream(scanned, client, name):
    url = f"/api/tracks/{scanned[name]['id']}/stream"
    full = client.get(url).content
    size = len(full)
    block = 4 if name == "a.flac" else 6  # stereo 16-bit / stereo 24-bit
    for header, first, last in [
        ("bytes=0-0", 0, 0),
        ("bytes=0-43", 0, 43),  # the header alone
        ("bytes=40-49", 40, 49),  # header and the first samples
        (f"bytes={44 + block * 1000 + 1}-{44 + block * 5000 + 2}", 44 + block * 1000 + 1, 44 + block * 5000 + 2),  # mid-frame edges
        (f"bytes={size // 2}-", size // 2, size - 1),
        ("bytes=-7", size - 7, size - 1),
    ]:
        r = client.get(url, headers={"Range": header})
        assert r.status_code == 206, header
        assert r.headers["content-range"] == f"bytes {first}-{last}/{size}", header
        assert r.content == full[first : last + 1], header


def test_flac_wav_rejects_unsatisfiable_ranges(scanned, client):
    url = f"/api/tracks/{scanned['a.flac']['id']}/stream"
    size = len(client.get(url).content)
    r = client.get(url, headers={"Range": f"bytes={size}-"})
    assert r.status_code == 416
    assert r.headers["content-range"] == f"bytes */{size}"


def test_flac_file_on_disk_is_not_changed_by_streaming(scanned, client, music):
    path = music / "rock" / "a.flac"
    before = path.read_bytes()
    client.get(f"/api/tracks/{scanned['a.flac']['id']}/stream", headers={"Range": "bytes=1000-"})
    assert path.read_bytes() == before


def test_stream_404_when_the_file_is_gone(scanned, client, music):
    (music / "rock" / "a.flac").unlink()
    assert client.get(f"/api/tracks/{scanned['a.flac']['id']}/stream").status_code == 404


# ---------------------------------------------------------------------------
# Cover art
# ---------------------------------------------------------------------------


def test_artwork_undo_only_removes_app_edits(client, music, monkeypatch):
    first = music / "rock" / "a.flac"
    first.rename(music / ".hidden" / "saved.flac")
    scan(client, music)
    track = tracks(client)["b.flac"]
    finder = client.app.state.lossless.artwork.finder
    cover = Cover(PNG, "image/png")
    monkeypatch.setattr(finder, "find", lambda album, artist: ("fixture", cover))
    result = client.post(f"/api/tracks/{track['id']}/artwork/fetch").json()
    assert result["applied"] == 1
    (music / ".hidden" / "saved.flac").rename(first)
    scan(client, music)
    url = f"/api/albums/{track['album_id']}/artwork/undo"
    undo = client.post(url, json={"sha256": cover.sha256}).json()
    assert undo["removed"] == 1 and not undo["cover_cleared"]
    assert FLAC(first).pictures[0].data == PNG
    assert not FLAC(music / "rock" / "b.flac").pictures
    assert client.post(url, json={"sha256": cover.sha256}).json()["removed"] == 0


def test_library_cover_preview_preserves_original_and_uses_separate_etag(scanned, client):
    album_id = scanned["a.flac"]["album_id"]
    image = BytesIO()
    Image.new("RGB", (1200, 1000), "red").save(image, "JPEG")
    client.app.state.lossless.library.set_album_cover(album_id, Cover(image.getvalue(), "image/jpeg"))
    url = f"/api/albums/{album_id}/cover"
    original = client.get(url)
    assert original.content == image.getvalue()
    preview = client.get(url + "?thumbnail=true", headers={"If-None-Match": original.headers["etag"]})
    assert preview.status_code == 200
    assert Image.open(BytesIO(preview.content)).size == (480, 400)
    assert len(preview.content) < len(original.content)
    assert client.get(url + "?thumbnail=true", headers={"If-None-Match": preview.headers["etag"]}).status_code == 304


def test_cover_art_is_extracted_and_served_safely(scanned, client):
    album_id = scanned["a.flac"]["album_id"]
    r = client.get(f"/api/albums/{album_id}/cover")
    assert r.status_code == 200
    assert r.content == PNG
    assert r.headers["content-type"] == "image/png"
    assert r.headers["x-content-type-options"] == "nosniff"
    again = client.get(f"/api/albums/{album_id}/cover", headers={"If-None-Match": r.headers["etag"]})
    assert again.status_code == 304
    assert client.get(f"/api/albums/{scanned['c.wav']['album_id']}/cover").status_code == 404  # no art
    assert client.get("/api/albums/99999/cover").status_code == 404


def test_cover_mime_comes_from_the_image_bytes_not_the_tag(client, music):
    """A tag claiming text/html must not make the server emit text/html, and
    non-image data labelled image/png is dropped."""
    flac = FLAC(str(music / "rock" / "a.flac"))
    flac.clear_pictures()
    liar = Picture()
    liar.type, liar.mime, liar.data = 3, "text/html", PNG
    flac.add_picture(liar)
    flac.save()

    flac = FLAC(str(music / "rock" / "b.flac"))
    flac["album"] = "Solo"
    junk = Picture()
    junk.type, junk.mime, junk.data = 3, "image/png", b"<script>alert(1)</script>"
    flac.add_picture(junk)
    flac.save()

    scan(client, music)
    t = tracks(client)
    served = client.get(f"/api/albums/{t['a.flac']['album_id']}/cover")
    assert (served.status_code, served.headers["content-type"], served.content) == (200, "image/png", PNG)
    assert t["b.flac"]["album_id"] is not None
    assert client.get(f"/api/albums/{t['b.flac']['album_id']}/cover").status_code == 404


def test_a_changed_cover_replaces_the_album_cover_on_rescan(client, music):
    scan(client, music)
    album_id = tracks(client)["a.flac"]["album_id"]
    new_cover = PNG + b"\x00" * 8  # still a PNG by its signature
    path = music / "rock" / "a.flac"
    flac = FLAC(str(path))
    flac.clear_pictures()
    pic = Picture()
    pic.type, pic.mime, pic.data = 3, "image/png", new_cover
    flac.add_picture(pic)
    flac.save()

    scan(client, music)

    assert client.get(f"/api/albums/{album_id}/cover").content == new_cover


# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------


def test_v1_migration_preserves_rows_and_prevents_id_reuse(tmp_path):
    path = tmp_path / "legacy.db"
    conn = sqlite3.connect(path)
    conn.executescript(_SCHEMA.replace(" AUTOINCREMENT", ""))
    conn.executescript("""
        INSERT INTO albums(album_key, title, created_at) VALUES ('old', 'Old', 0);
        INSERT INTO tracks(file_path, mtime, file_size, status, scanned_at, album_id)
            VALUES ('old', 0, 0, 'ok', 0, 1);
        PRAGMA user_version = 1;
    """)
    conn.close()
    db = Database(path)
    try:
        conn = db.connect()
        assert conn.execute("SELECT album_id FROM tracks WHERE id=1").fetchone()[0] == 1
        conn.execute("DELETE FROM tracks")
        conn.execute("DELETE FROM albums")
        assert conn.execute("INSERT INTO albums(album_key, title, created_at) VALUES ('new', 'New', 0)").lastrowid > 1
        assert conn.execute("INSERT INTO tracks(file_path, mtime, file_size, status, scanned_at) "
                            "VALUES ('new', 0, 0, 'ok', 0)").lastrowid > 1
        assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    finally:
        db.close()


def test_database_uses_wal_and_has_the_expected_tables(client):
    db = client.app.state.lossless.db
    conn = db.connect()
    assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert {"tracks", "albums", "scan_jobs", "analysis_reports"} <= names
    cols = {r[1] for r in conn.execute("PRAGMA table_info(analysis_reports)")}
    assert {"dr_score", "transcode_verdict", "md5_status", "spec_data", "clipped_samples"} <= cols
    cols = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}
    assert {
        "file_path", "mtime", "file_size", "codec", "sample_rate", "bit_depth",
        "channels", "duration_sec", "bitrate", "chromaprint",
    } <= cols  # fmt: skip


def test_database_rejects_in_memory_paths(tmp_path):
    from backend.db import DatabaseError

    for bad in (":memory:", ""):
        with pytest.raises(DatabaseError):
            Database(bad)


def test_index_survives_a_restart_and_unfinished_jobs_are_closed(tmp_path, music, monkeypatch):
    db_path = tmp_path / "state" / "library.db"
    with TestClient(create_app(db_path, workers=2, fingerprint=False)) as c:
        scan(c, music)
    with sqlite3.connect(db_path) as conn:  # simulate a crash mid-scan
        conn.execute("INSERT INTO scan_jobs (root_path, status, created_at) VALUES ('/x', 'running', 0)")

    with TestClient(create_app(db_path, workers=2, fingerprint=False)) as c:
        assert c.get("/api/tracks").json()["total"] == 5
        job = c.get("/api/scan/status?job_id=2").json()["job"]
        assert job["status"] == "failed" and "interrupted" in job["message"]
        analyzed = []
        real = scanner_mod.analyze_file
        monkeypatch.setattr(scanner_mod, "analyze_file", lambda p, **kw: analyzed.append(p) or real(p, **kw))
        assert scan(c, music)["skipped"] == 5 and analyzed == []  # incremental state persisted


def test_concurrent_reads_and_writes_do_not_fail(tmp_path):
    """WAL: readers on other threads are never blocked by a writer."""
    library = Library(Database(tmp_path / "w.db"))
    errors: list[Exception] = []
    stop = threading.Event()

    def reader():
        try:
            while not stop.is_set():
                library.db.connect().execute("SELECT COUNT(*) FROM tracks").fetchone()
        except Exception as exc:
            errors.append(exc)

    from backend.db.models import TrackRecord, TrackStatus

    threads = [threading.Thread(target=reader) for _ in range(4)]
    for t in threads:
        t.start()
    try:
        for i in range(200):
            library.upsert_track(TrackRecord(f"/m/{i}.flac", i, i, TrackStatus.OK))
    finally:
        stop.set()
        for t in threads:
            t.join()
    assert not errors
    assert library.list_tracks(__import__("backend.db.models", fromlist=["TrackQuery"]).TrackQuery())[0] == 200
    library.db.close()


def test_scanner_requires_at_least_one_worker(tmp_path):
    library = Library(Database(tmp_path / "w.db"))
    with pytest.raises(ValueError):
        Scanner(library, workers=0)
    library.db.close()


def test_chromaprint_is_stored_when_fpcalc_is_available(tmp_path, music, monkeypatch):
    calls = []

    def fake_run(cmd, **kwargs):
        calls.append(cmd)

        class Result:
            returncode = 0
            stdout = json.dumps({"duration": 5, "fingerprint": "AQADtEmUaEmkEEn"}).encode()

        return Result()

    monkeypatch.setattr(scanner_mod.shutil, "which", lambda name: "/usr/local/bin/fpcalc")
    monkeypatch.setattr(scanner_mod.subprocess, "run", fake_run)
    app = create_app(tmp_path / "state" / "library.db", workers=2, fingerprint=True)
    with TestClient(app) as c:
        scan(c, music)
        db = c.app.state.lossless.db
        values = {r[0] for r in db.connect().execute("SELECT chromaprint FROM tracks")}
    assert values == {"AQADtEmUaEmkEEn"}
    assert all(cmd[0] == "/usr/local/bin/fpcalc" and cmd[-1].startswith("/") for cmd in calls)
    assert len(calls) == 5


def test_chromaprint_is_null_without_fpcalc(scanned, client):
    db = client.app.state.lossless.db
    assert {r[0] for r in db.connect().execute("SELECT chromaprint FROM tracks")} == {None}


# ---------------------------------------------------------------------------
# CORS (Vite dev server)
# ---------------------------------------------------------------------------


def test_cors_preflight_allows_the_vite_dev_origin_for_batch_tags(client):
    r = client.options(
        "/api/tracks/batch-tags",
        headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "PATCH",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert r.status_code == 200
    assert r.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert "PATCH" in r.headers["access-control-allow-methods"]


def test_cors_exposes_range_headers_and_rejects_other_origins(scanned, client):
    url = f"/api/tracks/{scanned['a.flac']['id']}/stream"
    ok = client.get(url, headers={"Origin": "http://localhost:5173", "Range": "bytes=0-9"})
    assert ok.status_code == 206
    assert ok.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert "content-range" in ok.headers["access-control-expose-headers"].lower()

    other = client.get(url, headers={"Origin": "http://evil.example", "Range": "bytes=0-9"})
    assert "access-control-allow-origin" not in other.headers


def test_scanner_accepts_every_aiff_extension():
    from backend.db.scanner import is_audio_name

    for name in ("a.aiff", "b.aif", "c.aifc", "D.AIFF"):
        assert is_audio_name(name), name
    assert not is_audio_name("._a.aiff")  # AppleDouble forks stay ignored


def test_waveform_tracks_peaks_and_refreshes_after_replacement(scanned, client, music):
    path = music / "jazz/c.wav"
    url = f"/api/tracks/{scanned['c.wav']['id']}/waveform"
    wave = np.zeros((513, 2))
    wave[1, 0], wave[-1, 1] = -0.5, 0.99
    sf.write(path, wave, RATE)
    response = client.get(url)
    assert response.status_code == 200
    peaks = response.json()
    assert len(peaks) == 256 and peaks == [128] + [0] * 254 + [252]
    sf.write(path, np.zeros(4), RATE)
    assert client.get(url).json() == [0] * 4
    path.unlink()
    assert client.get(url).status_code == 404
    assert client.get("/api/tracks/999999/waveform").status_code == 404
    assert len(client.get(f"/api/tracks/{scanned['a.flac']['id']}/waveform").json()) == 256


def test_lyrics_preview_save_restore_and_conflict(scanned, client, music):
    path = music / "rock/a.flac"
    original = pcm(path)
    url = f"/api/tracks/{scanned['a.flac']['id']}/lyrics"
    text = "[offset:-250]\n[00:01.100]One\n[00:02.000]Two"
    preview = client.post("/api/lyrics/preview", json={"text": text}).json()
    assert [line["time_s"] for line in preview["lines"]] == [1.35, 2.25]
    assert client.get(url).json()["lyrics"] is None
    assert client.put(url, json={"text": text, "expected": ""}).json()["lyrics"] == preview
    assert client.put(url, json={"text": "stale", "expected": ""}).status_code == 409
    assert client.put(url, json={"text": "edited", "expected": text}).status_code == 200
    assert client.put(url, json={"text": text, "expected": "edited"}).json()["lyrics"] == preview
    assert client.post("/api/lyrics/preview", json={"text": "  "}).status_code == 422
    np.testing.assert_array_equal(pcm(path), original)


def test_metadata_recovery_is_read_only_and_limits_online_payload(scanned, client, music, monkeypatch):
    from urllib.parse import parse_qs, urlsplit
    from backend.api import recovery

    track_id = scanned["a.flac"]["id"]
    url = f"/api/tracks/{track_id}/metadata/lookup"
    before = (music / "rock/a.flac").read_bytes()
    requests = []

    def fetch(url, headers, timeout):
        requests.append(parse_qs(urlsplit(url).query))
        if "acoustid.org" in url:
            recording = {"title": "Audio match", "artists": [{"name": "Band"}], "releasegroups": [{"title": "First"}]}
            return 200, {}, json.dumps({"results": [{"recordings": [recording]}]}).encode()
        return 200, {}, b'{"results":[{"trackName":"Song","artistName":"Name","releaseDate":"2020-01-02T10:00Z"}]}'

    monkeypatch.setattr(recovery, "urllib_transport", fetch)
    monkeypatch.setattr(recovery, "_next_lookup", 0)
    monkeypatch.setenv("LOSSLESS_ACOUSTID_KEY", "test-key")
    assert client.post(url, json={"source": "acoustid"}).status_code == 422
    with client.app.state.lossless.db.write() as conn:
        conn.execute("UPDATE tracks SET chromaprint = 'same' WHERE id IN (?,?)", (track_id, scanned["b.flac"]["id"]))
    matches = client.post(url, json={"source": "library"}).json()
    assert [match["title"] for match in matches] == ["Bravo"]
    assert not requests
    assert client.post(url, json={"source": "acoustid"}).json() == [
        {"title": "Audio match", "artist": "Band", "album": "First"}]
    assert requests[0]["fingerprint"] == ["same"]
    assert set(requests[0]) == {"client", "duration", "fingerprint", "meta"}
    monkeypatch.setattr(recovery, "_next_lookup", 0)
    match = client.post(url, json={"source": "itunes", "term": "Song Name"}).json()[0]
    assert match["date"] == "2020-01-02" and requests[1]["term"] == ["Song Name"]
    assert (music / "rock/a.flac").read_bytes() == before
