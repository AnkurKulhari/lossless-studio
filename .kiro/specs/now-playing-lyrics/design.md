# Design Document: Now Playing View, Lyrics and Artwork

## Overview

The mini player (`Transport.tsx`) gets an expand control. It opens a full-window Now Playing view: artwork, track details, the quality line and player controls on the left, and lyrics on the right. The lyrics come from the audio file's tags. When a file has none, the user can look them up on LRCLIB, preview them, and save them into the file through the existing safe tag editor. When the playing album has no artwork, the backend finds a cover on MusicBrainz and the Cover Art Archive, or on iTunes Search, embeds it into the album's files and stores it for the library. A toast offers Undo.

Key decisions:

1. **Lyrics are read from the file on request, not from the database.** The scan stores normalized tags in `tags_json`, but lyrics can be large and the view needs the exact text. `GET /api/tracks/{id}/lyrics` opens the file with mutagen each time. That costs a few milliseconds and avoids a schema change.
2. **LRC parsing happens on the backend.** The backend returns both the raw text and parsed lines (`time_s`, `text`). The parser is pure Python, so `hypothesis` can test it. The frontend only picks the active line, a binary search tested with `fast-check`.
3. **LRCLIB is called from the backend.** Browsers cannot set `User-Agent`, which LRCLIB asks clients to send. The backend also controls the throttling and the 10 s timeout. It uses `urllib.request` from the standard library, so no runtime dependency is added. `httpx` stays a test-only dependency.
4. **Saving reuses the Tag_Editor's copy, check and replace path.** `tagger.py` is refactored so batch tag edits and lyrics saves share one `_safe_edit` routine. A lyrics save checks the same things a tag edit does: the audio payload digest, the stream properties and every logical tag field. It also checks that the lyrics read back as written.
5. **The expand animation uses `clip-path`, and the artwork moves with FLIP.** Both run through the Web Animations API on composited properties (`clip-path`, `transform`, `opacity`). Nothing is laid out twice, and the mini player and audio engine are never unmounted, so playback cannot glitch (Requirement 1.10).
6. **The visual language is the existing app's.** It uses the system font, `--color-accent`, `--color-hairline`, `rounded-xl` and `rounded-full`, white text at set opacities, and lucide icons only where they replace a word. There are no cards inside the view, no gradient text and no glows. The only color is the artwork's own, blurred into the background.
7. **Artwork is handled per album, on the backend, in one request.** `POST /api/tracks/{id}/artwork/fetch` resolves the track's album and returns at once when the album already has a cover. Otherwise it looks the cover up, downloads it, checks it and embeds it into each eligible file through the same `_safe_edit` routine, then stores it as the album cover. A per-album lock joins concurrent requests (10.18), and an in-memory set implements the Artwork_Session_Memory (10.3).
8. **Undo is keyed by image hash.** Undo removes only pictures whose SHA-256 equals the applied image's, so it cannot delete a cover the user added afterwards (11.3, 11.4).
9. **The browser is told when a cover changes.** Cover URLs gain a `?v=<sha>` version from a small frontend store. Without it, the `Cover` component's in-memory "missing" set and the browser cache would keep showing the placeholder (10.13).

## Architecture

```mermaid
flowchart LR
    subgraph Frontend
        T[Transport / mini player] -->|expand| NP[NowPlayingView]
        NP --> AP[ArtworkPane]
        NP --> LP[LyricsPane]
        AP --> PC[PlayerControls]
        T --> PC
        PC --> PS[(usePlayer store)]
        LP --> UL[useTrackLyrics]
        LP --> AL[activeLineIndex + usePlayhead]
        UL --> API[api client]
        NP --> UA[useAlbumArtwork]
        UA --> API
        UA --> CV[(coverVersions store)]
        CV --> CO[Cover components]
    end
    subgraph Backend
        R1[GET /tracks/id/lyrics] --> LY[db/lyrics.py]
        R2[POST /tracks/id/lyrics/lookup] --> LC[api/lrclib.py]
        LC -->|HTTPS, User-Agent| LR[(lrclib.net)]
        LC --> LY
        R3[PUT /tracks/id/lyrics] --> TG[db/tagger.py _safe_edit]
        TG --> LY
        TG --> DB[(SQLite: tracks)]
        R4[POST /tracks/id/artwork/fetch] --> AS[api/artwork.py ArtworkService]
        R5[POST /albums/id/artwork/undo] --> AS
        AS -->|1 req/s| MB[(musicbrainz.org)]
        AS --> CAA[(coverartarchive.org)]
        AS --> IT[(itunes.apple.com)]
        AS --> TG
        AS --> DB
    end
    API --> R1 & R2 & R3 & R4 & R5
```

Save sequence:

```mermaid
sequenceDiagram
    participant U as User
    participant LP as LyricsPane
    participant API as PUT /lyrics
    participant TG as tagger._safe_edit
    participant F as Audio file
    U->>LP: Save to file
    LP->>API: {text}
    API->>TG: save_lyrics(track_id, text)
    TG->>F: copy to .lstudio-*.tmp
    TG->>F: write_lyrics_in_place(copy)
    TG->>TG: verify digest, stream, tags, lyrics read-back
    TG->>F: os.replace(copy, original)
    TG->>TG: library.update_track_tags(mtime, size)
    API-->>LP: LyricsOut (embedded)
    LP-->>U: show saved lyrics, toast
```

## Components and Interfaces

### Backend: `backend/db/lyrics.py` (new)

This module holds pure parsing and formatting, plus mutagen-based tag access. It has no HTTP imports.

```python
WRITABLE_CONTAINERS: frozenset[Container] = frozenset({Container.FLAC, Container.WAV, Container.MP4})
MAX_LYRICS_CHARS = 100_000

@dataclass(frozen=True)
class LyricLine:
    time_s: float | None        # None for plain lyrics
    text: str

@dataclass(frozen=True)
class Lyrics:
    kind: Literal["synced", "plain"]
    text: str                   # normalized source text
    lines: tuple[LyricLine, ...]

def normalize_lyrics_text(text: str) -> str            # CRLF/CR -> LF, strip trailing blank lines
def validate_lyrics_text(text: str) -> str             # normalize, then raise LyricsError if empty, too long or has NUL
def parse_lyrics(text: str) -> Lyrics                  # "synced" iff parse_lrc finds >= 1 timestamped line
def parse_lrc(text: str) -> list[LyricLine]
def format_lrc(lines: Iterable[LyricLine]) -> str
def read_embedded_lyrics(path: Path) -> str | None     # per container, see table
def write_lyrics_in_place(path: Path, text: str) -> None
```

**LRC grammar** (Requirement 5):

- A timestamp is `\[(\d+):([0-5]\d)(?:[.:](\d{1,3}))?\]`. The minutes may have any length, and seconds must be 00 to 59. A fraction of 1 to 3 digits is read as a decimal: `.5` is 500 ms and `.05` is 50 ms. A line whose leading brackets do not all match this pattern is plain text (5.8).
- A line that starts with one or more timestamps produces one `LyricLine` per timestamp, all with the text after the last timestamp, stripped (5.1). Empty text is kept (5.6).
- `[offset:±N]` sets an offset in milliseconds. A positive offset means the lyrics should appear earlier, so `time = max(0, t - N/1000)` (5.3). Only the last offset tag counts.
- `[xx:...]` where `xx` is letters (`ar`, `ti`, `al`, `by`, `length`, `re`, `ve` and so on) is metadata and produces no line (5.4).
- Lines that start with no timestamp and are not metadata are kept as text in a synced document, but produce no `LyricLine`. LRCLIB never produces them.
- The output is stable-sorted by `time_s` (5.5).
- `format_lrc` writes `[mm:ss.xx] text`, with minutes zero-padded to at least two digits and hundredths rounded half up. A text that would itself start with something like a timestamp is written after a single space, so it parses back as text (5.7).

**Where lyrics are stored** (Requirements 4.2, 4.3, 8.4, 8.6):

| Container | Read | Write |
|---|---|---|
| FLAC | Vorbis `LYRICS` and `UNSYNCEDLYRICS`. Prefer the one that parses as synced, otherwise `LYRICS`, otherwise `UNSYNCEDLYRICS`. Multiple values are joined with `\n`. | Set `LYRICS` to one value and delete `UNSYNCEDLYRICS`. |
| WAV (ID3) | All `USLT` frames. Prefer one that parses as synced, otherwise the first. | Delete every `USLT` frame, then add one `USLT(encoding=UTF8, lang="XXX", desc="", text=...)`. Keep the file's ID3 version, as `_write_wav` does. |
| MP4 | `©lyr` | Set `©lyr` to one value. |
| AIFF, CAF | ID3 `USLT` for AIFF; CAF has none | Not writable (`LyricsError`) |

### Backend: `backend/db/tagger.py` (refactored)

`_edit_one` becomes a generic routine. `batch_edit_tags` keeps its behavior and its tests.

```python
class FileChangedError(TagError): ...                  # mtime/size differ from the scan

def _safe_edit(library, track_id, row,
               write: Callable[[Path], None],
               check: Callable[[Path, TagInfo], None]) -> TagInfo: ...

def save_lyrics(library: Library, track_id: int, text: str) -> str:
    """Validate, write, verify, replace and update the DB. Returns the normalized text.
    Raises KeyError (unknown track), LyricsError (invalid text or container not writable),
    FileChangedError and TagError."""
```

`_safe_edit` holds the existing steps: take `_edit_lock`, check the stat against the scan, read the metadata and tags before the edit, take the payload digest, copy to `.lstudio-<uuid>.tmp`, call `write(scratch)`, verify, `os.replace`, then `update_track_tags`. The verify step always checks the digest and the stream identity, then calls `check(scratch, after)`. For lyrics, `check` asserts that every `TAG_FIELDS` value equals the value before the edit, and that `read_embedded_lyrics(scratch) == text`.

### Backend: `backend/api/lrclib.py` (new)

```python
Transport = Callable[[str, Mapping[str, str], float], tuple[int, Mapping[str, str], bytes]]

@dataclass(frozen=True)
class LrclibMatch:
    lrclib_id: int; track_name: str; artist_name: str; album_name: str; duration_s: float

@dataclass(frozen=True)
class LookupResult:
    status: Literal["found", "not_found", "instrumental"]
    match: LrclibMatch | None
    text: str | None            # syncedLyrics if non-empty, else plainLyrics

class LrclibRateLimited(Exception): retry_after_s: int
class LrclibUnavailable(Exception): ...

class LrclibClient:
    def __init__(self, transport: Transport = urllib_transport, *,
                 base_url: str = "https://lrclib.net", user_agent: str = USER_AGENT,
                 timeout_s: float = 10.0, min_interval_s: float = 0.3) -> None: ...
    def lookup(self, title: str, artist: str, album: str | None, duration_s: float | None) -> LookupResult: ...
```

`lookup` works as follows:

1. Call `GET /api/get` with `track_name`, `artist_name`, `album_name` (when set) and `duration` (`round(duration_s)`, only when it is between 1 and 3600).
2. On 200, take that record. On 404, call `GET /api/search` with `track_name` and `artist_name`, and take the first record with `abs(record.duration - duration_s) <= 3`. When the duration is unknown, take the first record. When there is no record, the status is `not_found` (7.3).
3. A record with `instrumental: true`, or with neither lyrics field set, gives `instrumental` (7.10). Otherwise the status is `found`, with `text` set to `syncedLyrics` if it is non-empty and `plainLyrics` if not (7.6).
4. A 429 or 503 raises `LrclibRateLimited`, using `Retry-After` (default 5 s) (7.11). Timeouts, connection errors, other statuses and bodies that are not JSON raise `LrclibUnavailable` (7.12).

Every request sends `User-Agent: LosslessStudio/<version> (+local music library)` and `Accept: application/json` (7.4). One lock serializes requests, and calls are at least `min_interval_s` apart, following LRCLIB's throttling guidance. The query never contains anything but the four fields (7.5).

### Backend: routes and schemas

| Method | Path | Body | Response | Errors |
|---|---|---|---|---|
| GET | `/api/tracks/{id}/lyrics` | | `LyricsOut` | 404 unknown or missing file, 422 unreadable file |
| POST | `/api/tracks/{id}/lyrics/lookup` | | `LyricsLookupOut` | 404, 422 no title or artist, 503 rate limited (`Retry-After` header and message), 502 LRCLIB unreachable |
| PUT | `/api/tracks/{id}/lyrics` | `LyricsSaveIn {text}` | `LyricsOut` | 404, 409 file changed since scan, 415 container not writable, 422 invalid text, 500 other `TagError` |

```python
class LyricLineOut(BaseModel):  time_s: float | None; text: str
class LyricsBody(BaseModel):    kind: Literal["synced", "plain"]; text: str; lines: list[LyricLineOut]
class LyricsOut(BaseModel):     track_id: int; writable: bool; container: str; lyrics: LyricsBody | None
class LrclibMatchOut(BaseModel): lrclib_id: int; track_name: str; artist_name: str; album_name: str; duration_s: float
class LyricsLookupOut(BaseModel):
    status: Literal["found", "not_found", "instrumental"]
    searched_title: str; searched_artist: str
    match: LrclibMatchOut | None; lyrics: LyricsBody | None
class LyricsSaveIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1, max_length=100_000)
```

`writable` is `container in WRITABLE_CONTAINERS`, where the container is sniffed from the file bytes. `AppState` gains `lrclib: LrclibClient`, created in the lifespan. The lookup route is a plain `def`, so it runs in FastAPI's thread pool and never blocks the event loop.

### Backend: artwork

#### `backend/db/tags.py` (extended)

```python
def embedded_picture_hashes(path: Path) -> list[str]           # SHA-256 of every embedded picture, any type
def embed_front_cover_in_place(path: Path, cover: Cover) -> None
def remove_pictures_in_place(path: Path, sha256: str) -> int    # number of pictures removed
```

| Container | Embed (10.9) | Remove (11.3) |
|---|---|---|
| FLAC | `Picture(type=3, mime, desc="", data)`, added with `add_picture`. Width and height are read from the PNG `IHDR` or the JPEG `SOFn` header when present, otherwise left at 0. | Keep every picture whose hash differs, then `clear_pictures()` and re-add them in order. |
| WAV (ID3) | `APIC(encoding=UTF8, mime, type=3, desc="", data)`. The file's ID3 version is kept. | `delall("APIC")`, then re-add the frames whose hash differs. |
| MP4 | `covr = [MP4Cover(data, FORMAT_JPEG or FORMAT_PNG)]` | Filter `covr` by hash, and delete the atom when it ends up empty. |

Embedding is only called for files with no picture at all (10.9, 10.10). `_OPENERS` already reads covers for these three containers, so `read_tag_info` can check the read-back cover.

#### `backend/db/tagger.py` (extended)

```python
def embed_album_cover(library, track_ids: Sequence[int], cover: Cover) -> list[TagEditResult]
def remove_album_cover(library, track_ids: Sequence[int], sha256: str) -> list[TagEditResult]
```

Both call `_safe_edit` once per track and carry on after a failure (10.12). The `check` callback compares the copy with the original:

- **Embed:** every `TAG_FIELDS` value is unchanged, the embedded lyrics are unchanged, the picture hashes before plus the new hash equal the hashes after, and `read_tag_info(...).cover.sha256` equals the new hash.
- **Remove:** every `TAG_FIELDS` value is unchanged, the lyrics are unchanged, and the hashes after equal the hashes before with the applied hash taken out (11.3).

A track whose picture hashes do not include the applied hash is reported as `skipped`, and its file is not copied (11.4). The lyrics `check` from `save_lyrics` also compares the picture hashes (8.5).

`_safe_edit` calls `library.update_track_tags`, which stores the new `mtime` and `file_size`. Its `_resolve_album` uses `COALESCE`, which would set the album cover on embed but never clear it, so the album cover is handled explicitly by the methods below.

#### `backend/db/library.py` (extended)

```python
def get_album(self, album_id: int) -> sqlite3.Row | None
def album_track_ids(self, album_id: int) -> list[int]
def set_album_cover(self, album_id: int, cover: Cover) -> None                 # 10.13, 10.14
def clear_album_cover_if(self, album_id: int, sha256: str) -> bool             # 11.5: only when the stored hash matches
```

#### `backend/api/artwork.py` (new)

```python
@dataclass(frozen=True)
class ArtworkCandidate:
    source: Literal["coverartarchive", "itunes"]
    url: str
    matched_title: str
    matched_artist: str

class ArtworkUnavailable(Exception): ...        # timeout, 429/503, 5xx, bad JSON

def accept_image(data: bytes) -> Cover | None   # sniff_image_mime in {jpeg, png} and len <= 5 MiB (10.8)
def normalize_name(s: str) -> str               # NFKC, casefold, drop (...) and [...], non-alphanumerics -> one space, trim

class ArtworkFinder:
    def __init__(self, transport: Transport = urllib_transport, *, user_agent: str,
                 timeout_s: float = 10.0, mb_interval_s: float = 1.0, clock=time.monotonic, sleep=time.sleep): ...
    def find(self, album: str, artist: str) -> tuple[ArtworkCandidate, Cover] | None

class ArtworkService:
    def __init__(self, library: Library, finder: ArtworkFinder) -> None: ...
    def fetch_for_track(self, track_id: int) -> ArtworkFetchResult
    def undo(self, album_id: int, sha256: str) -> ArtworkUndoResult
```

`ArtworkFinder.find` works as follows:

1. **MusicBrainz.** `GET https://musicbrainz.org/ws/2/release-group/?query=releasegroup:"<album>" AND artist:"<artist>"&fmt=json&limit=5`. Quotes and backslashes in the names are escaped for Lucene. The first result with `score >= 90` is taken (10.4).
2. **Cover Art Archive.** `GET https://coverartarchive.org/release-group/<mbid>/front-1200`. `urllib` follows the redirect to archive.org. A 404 means no image.
3. **iTunes Search** (only if steps 1 and 2 gave nothing). `GET https://itunes.apple.com/search?term=<artist> <album>&media=music&entity=album&limit=10`. The first result whose `normalize_name(collectionName)` and `normalize_name(artistName)` equal those of the track is taken. In its `artworkUrl100`, `/100x100bb.` is replaced with `/1200x1200bb.`, and a URL without that segment is skipped (10.5).
4. Each download must pass `accept_image` before it is returned. A rejected download counts as "no image" for that source.

The query strings only ever contain the album and artist, plus the fixed keys `fmt`, `limit`, `media`, `entity` and `term` (10.6). `User-Agent` is `LosslessStudio/<version>`, followed by ` ( <LOSSLESS_CONTACT> )` when that variable is set. MusicBrainz asks for a contact, so the backend logs a warning at startup when it is missing (10.7). A lock and the injected `clock` keep MusicBrainz requests at least `mb_interval_s` apart. A 429, a 503, a 5xx status, a timeout or invalid JSON raises `ArtworkUnavailable` (10.17). A 404 from any step means "not found".

`ArtworkService.fetch_for_track` works as follows:

1. **Skip cases.** Load the track. With no `album_id`, or no album artist and no artist, return `skipped` (10.2). When the album already has a cover, return `present`. When the album is in the session memory, return `not_found` with `remembered: true` (10.3).
2. **Lock.** Take the album's lock from a `dict[int, threading.Lock]`, guarded by one outer lock. After taking it, check the album's cover again, so a waiting request returns the first request's result (10.18).
3. **Find.** Call `finder.find(album_title, album_artist or artist)`. `None` adds the album to the session memory and returns `not_found` (10.16). `ArtworkUnavailable` returns `unavailable` and adds nothing to the memory (10.17).
4. **Embed.** Pick the album's tracks whose container is writable and whose `embedded_picture_hashes` is empty, and call `embed_album_cover` (10.9, 10.10).
5. **Store.** Call `set_album_cover` whatever the per-track results were. The status is `applied` when at least one file changed and `stored_only` when none could (10.13, 10.14).

`undo` calls `remove_album_cover` on the album's tracks and then `clear_album_cover_if`, and adds the album to the session memory (11.3 to 11.5).

#### Routes and schemas

| Method | Path | Body | Response | Errors |
|---|---|---|---|---|
| POST | `/api/tracks/{id}/artwork/fetch` | | `ArtworkFetchOut` | 404 unknown track |
| POST | `/api/albums/{id}/artwork/undo` | `{sha256}` | `ArtworkUndoOut` | 404 unknown album, 422 bad hash |

```python
class TrackFailureOut(BaseModel): track_id: int; error: str
class ArtworkFetchOut(BaseModel):
    status: Literal["present", "applied", "stored_only", "not_found", "skipped", "unavailable"]
    album_id: int | None; album_title: str | None
    cover_sha256: str | None; source: Literal["coverartarchive", "itunes"] | None
    applied: int; failed: list[TrackFailureOut]; remembered: bool; message: str | None
class ArtworkUndoIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
class ArtworkUndoOut(BaseModel):
    removed: int; skipped: int; failed: list[TrackFailureOut]; cover_cleared: bool
```

`unavailable` is a 200 response, not an error. The lookup runs in the background, and the pane only needs a caption. Both routes are plain `def`, so they run in the thread pool. `AppState` gains `artwork: ArtworkService`, built in the lifespan from the library and an `ArtworkFinder`.

### Backend: small fix in `backend/dsp/reader.py`

`_normalize_tags` takes `frame.text` for ID3 frames. For `USLT` that attribute is a single `str`, not a list, so `map()` currently splits the lyrics into one value per character. The fix wraps a `str` in a list. Without it, a WAV with lyrics would store thousands of one-character values in `tags_json`.

### Frontend: state

- `state/ui.ts` gains `nowPlayingOpen: boolean` and `setNowPlayingOpen(open: boolean)`. It also gains an `opener: HTMLElement | null` ref, which is kept outside React state, so focus can go back to the right control (1.8).
- Opening is a no-op while `usePlayer.nowPlaying` is null (1.6).

### Frontend: components

| File | Responsibility |
|---|---|
| `components/PlayerControls.tsx` (new, extracted from `Transport.tsx`) | `IconButton`, `Progress`, `VolumeControl` and `TransportButtons` (shuffle, previous, play/pause, next, repeat) with `size: "compact" | "large"`. `Transport` uses `compact`, and the Now Playing view uses `large`. Both read `usePlayer` and `useEngine`, so they always agree (3.2, 3.5). |
| `components/Transport.tsx` (changed) | The cover and title block becomes a `<button aria-label="Open Now Playing">`. A `ChevronUp` icon button is added to the right-hand cluster. Both are disabled when idle. The footer gets `id="mini-player"` and the cover gets `id="mini-player-cover"` for the animation. |
| `components/nowplaying/NowPlayingView.tsx` (new) | `role="dialog" aria-modal="true" aria-label="Now Playing"`, `fixed inset-0 z-50`, rendered in `App` after `<main>` so it covers the sidebar, library, inspector and A/B panel (1.7). It runs the open and close animations, traps focus, and handles Escape in a capture-phase `window` listener that calls `stopPropagation`, so the inspector's and A/B panel's Escape handlers do not also fire (1.4). Space and A/B keys are not handled here, so `useShortcuts` in `App` still receives them (1.9). |
| `components/nowplaying/ArtworkPane.tsx` (new) | Artwork, title, artist, album, `formatQualityLine` and `PlayerControls size="large"`. |
| `components/nowplaying/LyricsPane.tsx` (new) | Embedded lyrics, the lookup, the preview and saving (Requirements 4, 7, 8). |
| `components/nowplaying/SyncedLines.tsx` (new) | Renders the synced lines, highlights the active line, follows the playhead and seeks on click (Requirement 6). |
| `components/nowplaying/useAlbumArtwork.ts` (new) | When the view is open and the current track's `album_id` changes, it calls `api.fetchArtwork(trackId)` once per album id per page session (10.1). It exposes `{ phase, caption }` for the Artwork_Pane (10.15 to 10.17), ignores results whose album is no longer the current one when setting the caption (10.19), always updates `coverVersions` (10.13), and shows the toasts (11.1, 11.2). |
| `components/Cover.tsx` (changed) | Reads `useCoverVersions(albumId)`. A changed version clears the album from the `missing` set and appends `?v=<sha>` to the image URL. A version of `"none"` shows the placeholder without a request (11.6). |
| `state/covers.ts` (new) | `useCoverVersions`: a zustand map from album id to a cover hash or `"none"`, with `setCoverVersion(albumId, v)`. |
| `state/toasts.ts`, `components/Toasts.tsx` (changed) | A toast can carry `action?: { label: string; run: () => void }` and `durationMs?: number`. An action toast renders one text button and stays 10 s (11.1). |
| `components/nowplaying/useTrackLyrics.ts` (new) | A reducer for one track's lyrics state. Each request carries a token and stores its result only if the track id still matches (4.6, 8.11). |

### Frontend: pure helpers

```ts
// lib/quality.ts
export function resolutionTier(bitDepth: number | null, sampleRate: number | null): "Hi-Res Lossless" | "Lossless";
export function formatQualityLine(bitDepth: number | null, sampleRate: number | null): string | null;
//   (24, 96000)  -> "Hi-Res Lossless · 24-bit / 96 kHz"
//   (16, 44100)  -> "Lossless · 16-bit / 44.1 kHz"
//   (null, 96000) -> "Hi-Res Lossless · 96 kHz"
//   (null, null) -> null

// lib/lyrics.ts
export interface LyricLine { time_s: number | null; text: string }
export function activeLineIndex(lines: readonly LyricLine[], t: number): number;   // -1 before the first line
export function followScrollTop(lineTop: number, lineHeight: number, paneHeight: number): number; // line at 1/3
export class FollowGate { pause(now: number): void; resume(): void; isFollowing(now: number): boolean } // 4 s

// lib/motion.ts
export const prefersReducedMotion: () => boolean;
export function insetFromRect(r: DOMRect, vw: number, vh: number, radius: number): string; // "inset(t r b l round Rpx)"
export function flipTransform(from: DOMRect, to: DOMRect): string;                  // translate + scale
```

`resolutionTier` uses the same rule as the existing `isHiRes`: more than 16 bits, or more than 48 kHz. It ignores the transcode verdict, as the requirements specify. The sample rate is written like `formatSampleRate`, with a space added before "kHz" in this view only. The rest of the app keeps "24-bit/96kHz".

### Frontend: API client

```ts
api.lyrics(id, signal?): Promise<LyricsOut>
api.lookupLyrics(id, signal?): Promise<LyricsLookupOut>   // POST
api.saveLyrics(id, text): Promise<LyricsOut>              // PUT
api.fetchArtwork(trackId): Promise<ArtworkFetchOut>        // POST
api.undoArtwork(albumId, sha256): Promise<ArtworkUndoOut>  // POST
coverUrl(albumId, version?): string                        // appends ?v=version
```

`ApiError` already carries the status code and the server's `detail` text. For 503 the pane shows the server's message, which includes the wait time.

## Visual Design

The values below are the design. They keep the view consistent with the app.

**Opening and closing**

- On open, the overlay's `clip-path` animates from `insetFromRect(miniPlayerRect, radius 16px)` to `inset(0 round 0)`, over 380 ms with `cubic-bezier(0.32, 0.72, 0, 1)` (1.2).
- At the same time, the large artwork moves from the mini player's cover with a FLIP `transform` over the same 380 ms. The text and controls fade in from 140 ms to 380 ms.
- Closing runs the same animation in reverse over 320 ms, then the view unmounts (1.3).
- With Reduced Motion, the overlay fades its opacity from 0 to 1 over 120 ms. Nothing moves (1.5).
- If `element.animate` is missing (jsdom), the view skips straight to its end state.

**Background**

- The background is the cover image at `object-cover`, scaled 1.15, with `filter: blur(64px) saturate(1.15) brightness(0.32)`. A `rgba(0,0,0,0.45)` layer sits on top (2.8).
- Worst case is pure white artwork: the result is at most about 18 % of full brightness in sRGB. White text over it has a contrast of more than 9:1, and text at 45 % opacity has more than 3:1 (9.8). A unit test checks this with the contrast formula.
- Without artwork, the background is `--color-canvas` (2.9).

**Layout**

- At 960 px and wider, the layout is `grid-cols-[minmax(0,46%)_1fr]` with 56 px gutters (9.1). Below 960 px it is a single scrolling column, and the lyrics pane is 70 vh tall (9.2).
- A `ChevronDown` button (32 px, `bg-white/10`, `rounded-full`) sits at the top left, with `aria-label="Close Now Playing"`.

**Artwork pane**

The pane is vertically centered, and its content is at most 520 px wide.

- The artwork uses the existing `Cover` component (`rounded-xl`, `shadow-2xl shadow-black/50`), square, `min(520px, 46vw, 52vh)` on a side (2.1, 2.2).
- The title is 22 px semibold white. The artist is 15 px `white/70` and the album 13 px `white/50`. Each truncates on one line (2.3).
- The quality line is 12 px, tabular figures, `white/60`, with the tier in `white/85` medium. There is no badge, pill or icon (2.4 to 2.7).
- The progress bar fills the pane width, with elapsed and remaining times below it in 11 px `white/50`.
- The transport row is centered. Play/pause is a 56 px white circle with a black icon. The other buttons are 40 px and use `white/75` (`white` on hover, accent when pressed), as in the mini player. Volume sits on its own row below (3.1 to 3.4).

**Lyrics pane**

- The header is one 12 px `white/50` line. It says "Lyrics" on the left. On the right is either a text button, "Find other lyrics" (7.13), or, during a preview, "From LRCLIB · <title> — <artist>" with the album in `white/40`.
- **Synced lines:** 28 px, line height 1.25, semibold, `tracking-tight`, `max-w-[40ch]`, left-aligned, with 20 px between lines (9.7).
  - The active line is `white`. The others are `white/40` (6.1).
  - Color and opacity transition over 180 ms (9.6).
  - The active line has a 2 px accent bar 12 px to its left, which is the only accent in the pane (9.4).
  - An empty line renders as "· · ·" in `white/30`.
  - Each line is a `<button>` that seeks on click (6.6). There is 33 vh of padding at the top and 50 vh at the bottom.
- **Plain lyrics:** 18 px regular `white/80`, `whitespace-pre-line`, with no highlight (4.5).
- **No lyrics:** "No lyrics in this file." in 15 px `white/70`, then a "Find lyrics" button, then an 11 px `white/45` note: "Searches LRCLIB with the title, artist, album and length." (7.1, 7.5). When the title or artist is missing, the button is disabled and the note says "Add a title and artist tag to search." (7.7).
- **Buttons:** primary buttons such as "Save to file" and "Find lyrics" are `h-8 rounded-full bg-white text-black px-4 text-[12.5px] font-semibold`. Secondary buttons such as "Discard", "Try again" and "Back to current line" are `h-8 rounded-full border border-hairline bg-white/[0.06] text-white/85`.
- **Status text** replaces the lines area and uses the same 15 px `white/70` style: "Searching LRCLIB…", "No lyrics found for “<title>” by <artist>.", "LRCLIB lists this track as instrumental.", "LRCLIB is busy. Try again in N s." and "Couldn't reach LRCLIB." (7.8 to 7.12).
- Toasts use the existing `toast.success` ("Lyrics saved to <file name>") and `toast.error`.

**Artwork captions and toasts**

- The caption is one 11 px `white/45` line centered under the artwork placeholder. It never covers the artwork, and has no spinner or icon: "Looking for artwork…", "No artwork found online", "Couldn't reach artwork services", or "Artwork kept in the library; AIFF files can't hold it." (10.14 to 10.17).
- When the cover arrives, the `Cover` image replaces the placeholder with no extra animation (9.6).
- The toast reads "Added artwork to 12 tracks of “<album>”." with an **Undo** text button. When some tracks failed, it continues "2 tracks failed: <first error>" (11.1, 11.2).
- After Undo the toast reads "Removed the artwork from 12 tracks." (11.6).

**Not used anywhere in the view:** emoji, `bg-clip-text`, `drop-shadow` glows, `backdrop-blur` panels inside the view, gradient borders, decorative icons, animated gradients and counters (9.5).

## Data Models

There is no database schema change. A saved file's new `mtime` and `file_size`, and its raw tags including the lyrics key, are stored by the existing `Library.update_track_tags` (8.8).

Frontend types (`api/types.ts`):

```ts
export interface LyricLine { time_s: number | null; text: string }
export interface LyricsBody { kind: "synced" | "plain"; text: string; lines: LyricLine[] }
export interface LyricsOut { track_id: number; writable: boolean; container: string; lyrics: LyricsBody | null }
export interface LrclibMatch { lrclib_id: number; track_name: string; artist_name: string; album_name: string; duration_s: number }
export interface LyricsLookupOut {
  status: "found" | "not_found" | "instrumental";
  searched_title: string; searched_artist: string;
  match: LrclibMatch | null; lyrics: LyricsBody | null;
}
```

Lyrics pane state (`useTrackLyrics`):

```ts
type Embedded = { phase: "loading" } | { phase: "ready"; data: LyricsOut } | { phase: "error"; message: string };
type Lookup =
  | { phase: "idle" } | { phase: "searching" }
  | { phase: "preview"; result: LyricsLookupOut } | { phase: "saving"; result: LyricsLookupOut }
  | { phase: "empty"; result: LyricsLookupOut }          // not_found or instrumental
  | { phase: "failed"; message: string; retryAfterS?: number };
```

The pane shows lyrics in this order: a preview when `lookup.phase` is `preview` or `saving`, then the embedded lyrics, then the "no lyrics" state.

Artwork types (`api/types.ts`):

```ts
export type ArtworkStatus = "present" | "applied" | "stored_only" | "not_found" | "skipped" | "unavailable";
export interface ArtworkFetchOut {
  status: ArtworkStatus; album_id: number | null; album_title: string | null;
  cover_sha256: string | null; source: "coverartarchive" | "itunes" | null;
  applied: number; failed: { track_id: number; error: string }[]; remembered: boolean; message: string | null;
}
export interface ArtworkUndoOut { removed: number; skipped: number; failed: { track_id: number; error: string }[]; cover_cleared: boolean }
```

The Artwork_Session_Memory is an in-process `set[int]` of album ids in `ArtworkService`. It is cleared when the backend restarts. The frontend also keeps a per-page `Set<number>` of album ids it has already asked about, so reopening the view does not send a request again.

## Error Handling

| Situation | Backend | Frontend |
|---|---|---|
| Unknown track or missing file | 404 | Status text with the message |
| File cannot be read | 422 with the reader's message | Status text with the message (4.7) |
| No title or artist | 422 "title and artist tags are required" | Button already disabled (7.7) |
| LRCLIB 404 on both endpoints | 200 `not_found` | "No lyrics found…" (7.9) |
| LRCLIB 429 or 503 | 503 with `Retry-After` and message | "LRCLIB is busy. Try again in N s." and the Try again control is enabled once N s have passed (7.11) |
| LRCLIB timeout or other error | 502 "Couldn't reach LRCLIB: <reason>" | Message and "Try again" (7.12) |
| Save to AIFF or CAF | 415 | The Save button is hidden in advance using `writable` (8.9) |
| File changed since the scan | 409 "rescan before saving lyrics" | Preview kept, message shown (8.10) |
| Read-back or digest check fails | 500 with the `TagError` text; the original is untouched | Preview kept, message shown (8.5, 8.10) |
| Text invalid | 422 | Not reachable from the UI, since previews come from LRCLIB (8.12) |
| Track changes during a request | | The result is dropped by the token check (4.6, 8.11) |
| Artwork: no album or artist | 200 `skipped` | No caption |
| Artwork: nothing found | 200 `not_found`, album remembered | "No artwork found online" (10.16) |
| Artwork: timeout, 429, 503, 5xx | 200 `unavailable`, album not remembered | "Couldn't reach artwork services" (10.17) |
| Artwork: download not JPEG/PNG or over 5 MiB | Treated as "no image" for that source; the next source is tried | |
| Artwork: some tracks fail to embed | 200 `applied` with `failed` entries; the album cover is still stored | Toast with the failure count and first error (11.2) |
| Artwork: no writable track | 200 `stored_only` | Library-only caption (10.14) |
| Undo: a track's cover changed since apply | Counted as `skipped`; the file is untouched | Included in the toast count (11.4) |

## Correctness Properties

A property is a statement that should hold for every valid input. Each one is a single property test with at least 100 examples: `hypothesis` on the backend and `fast-check` on the frontend.

### Property 1: The LRC parser matches a reference model

*For any* LRC document generated from a model, the parsed lines equal those computed directly from the model. The model is a list of entries, each with zero or more timestamps in any accepted form (minutes of any length, 0 to 3 fraction digits) and a text, which may be empty. The document also has metadata tags, at most one `[offset:N]`, and lines with invalid timestamps (seconds of 60 or more). The model's result is one line per timestamp, with time `max(0, t - N/1000)`, stable-sorted by time. Metadata produces no lines, and invalid-timestamp lines are text. `parse_lyrics` reports `synced` exactly when the model has at least one valid timestamp.

**Validates: Requirements 4.2, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.8**

### Property 2: Formatting and re-parsing LRC keeps every line

*For any* list of lines with times from 0 to 6000 s and single-line texts (any Unicode without line breaks, possibly empty, possibly starting with bracketed text), `parse_lrc(format_lrc(lines))` returns the same texts in the same order, with each time within 5 ms of the original.

**Validates: Requirements 5.7**

### Property 3: The active line is the last line that has started

*For any* list of synced lines sorted by time and any playhead `t`, `activeLineIndex(lines, t)` equals the largest index `i` with `lines[i].time_s <= t`, or -1 when no line has started.

**Validates: Requirements 6.1, 6.2**

### Property 4: Lookup requests carry exactly the track signature

*For any* title, artist, optional album and optional duration, including Unicode, spaces, `&`, `?` and `#`, every request `LrclibClient.lookup` sends to the fake transport has the `User-Agent` header, uses only the query keys `track_name`, `artist_name`, `album_name` and `duration`, and decodes back to the given values, with the duration rounded and present only when it is between 1 and 3600 s.

**Validates: Requirements 7.2, 7.4, 7.5**

### Property 5: Lookup chooses the record a reference model would choose

*For any* `/api/get` outcome (a record or 404) and any list of search records with random durations, instrumental flags and lyrics fields, `lookup` returns the result of the model:

- the `get` record if there was one, otherwise the first search record within 3 s of the duration;
- `instrumental` when the chosen record is instrumental or has no lyrics;
- otherwise `found`, with the synced lyrics when they are non-empty and the plain lyrics if not;
- `not_found` when no record was chosen.

**Validates: Requirements 7.3, 7.6, 7.10**

### Property 6: Saving lyrics round-trips and changes nothing else

*For any* FLAC or WAV file with random audio and random tags, which may already hold `LYRICS`, `UNSYNCEDLYRICS` or `USLT` lyrics, and *for any* valid lyrics text (Unicode, `\n` and `\r\n` line breaks, synced or plain):

- after `save_lyrics`, `read_embedded_lyrics` returns the normalized text;
- the audio payload digest and the stream properties are unchanged;
- every logical tag field is unchanged;
- a FLAC file has no `UNSYNCEDLYRICS` left;
- the stored `mtime` and `file_size` match the file.

**Validates: Requirements 8.4, 8.5, 8.6**

### Property 7: Artwork source selection matches a reference model

*For any* MusicBrainz result list (random scores and ids), any Cover Art Archive outcome per release group (an image, 404 or a non-image body), and any iTunes result list (random names, possibly differing only by case, accents or bracketed suffixes, and random artwork URLs), `ArtworkFinder.find` returns the candidate the model chooses. The model takes the first MusicBrainz result with a score of at least 90 when its Cover Art Archive image is accepted. Otherwise it takes the first iTunes result whose normalized title and artist match and whose URL contains `/100x100bb.`, with the URL rewritten to `/1200x1200bb.` and the image accepted. Otherwise it returns `None`.

**Validates: Requirements 10.4, 10.5**

### Property 8: Artwork requests carry only the album and artist

*For any* album title and artist, including Unicode, quotes, backslashes and Lucene operators, every request `ArtworkFinder.find` sends has the `User-Agent` header, uses only the query keys `query`, `fmt`, `limit`, `term`, `media` and `entity`, and the values decode to the album and artist (with Lucene escaping undone for the MusicBrainz query) plus the fixed values.

**Validates: Requirements 10.6, 10.7**

### Property 9: Only small JPEG and PNG images are accepted

*For any* byte string, optionally starting with a JPEG, PNG, GIF, WebP or BMP signature, and of any length up to 6 MiB, `accept_image` returns a cover exactly when the signature is JPEG or PNG and the length is at most 5 MiB. The cover's MIME type matches the signature.

**Validates: Requirements 10.8**

### Property 10: Applying artwork fills the gaps and changes nothing else, and Undo restores the files

*For any* album of 1 to 6 generated FLAC and WAV files, some with existing pictures, some with lyrics and all with random tags, and an optional AIFF track:

- after `embed_album_cover`, exactly the FLAC and WAV tracks that had no picture hold one new front cover (type 3) with the applied hash;
- tracks that had pictures keep exactly their original picture hashes;
- every file keeps its audio payload digest, stream properties, tag fields and lyrics;
- the AIFF file is byte-identical.

After a following `remove_album_cover`, every file's picture hashes equal the original ones, and the album cover is cleared exactly when it held the applied hash.

**Validates: Requirements 10.9, 10.10, 10.11, 11.3, 11.5**

## Testing Strategy

**Property tests**

- **Backend (`hypothesis`):** properties 1, 2, 4, 5 and 6, in `backend/tests/test_lyrics.py`, `test_lrclib.py` and `test_lyrics_save.py`. Properties 7 to 10 are in `backend/tests/test_artwork.py` and `test_artwork_embed.py`, with a fake transport and in-memory images. A minimal valid PNG and JPEG are built in the test. Each test's docstring names its design property.
- **Frontend (`fast-check`, new dev dependency):** property 3, in `frontend/src/lib/lyrics.test.ts`, with `numRuns: 200`.

**Backend example and edge-case tests (`pytest`)**

- FLAC `LYRICS` versus `UNSYNCEDLYRICS` preference: all four combinations (4.3).
- The `USLT` normalization fix in `reader.py`.
- An MP4 lyrics round trip using `_build_mp4` from `test_reader.py`.
- AIFF reports `writable: false`, and a PUT returns 415 (8.9).
- PUT returns 409 after the file is touched (8.10).
- Text that is empty, 100,001 characters long or contains NUL returns 422 (8.12).
- A forced digest mismatch leaves the original byte-identical (8.5).
- LRCLIB returns 429 with `Retry-After: 12`, giving 503 with a message mentioning 12 s (7.11).
- A transport timeout gives 502 (7.12).
- A track without an artist gives 422 (7.7).
- After a save, a rescan reports the file as skipped (8.8).
- `GET /lyrics` and scanning never call the transport (7.5).
- The existing `batch_edit_tags` tests keep passing after the refactor.
- Artwork:
  - an album that already has a cover returns `present`, and the transport is not called (10.1);
  - no album or no artist returns `skipped` (10.2);
  - the second request after `not_found` is `remembered`, without a network call (10.3, 10.16);
  - with a fake clock, two lookups have MusicBrainz requests 1 s apart (10.7);
  - when one file was touched after the scan, the others still get the artwork (10.12);
  - after `applied`, `GET /api/albums/{id}/cover` returns the image (10.13);
  - an AIFF-only album gives `stored_only` (10.14);
  - a timeout and a 503 give `unavailable`, and the next call looks up again (10.17);
  - two threads with a blocking transport call it once (10.18);
  - Undo skips a cover that was replaced after apply (11.4).

**Frontend example tests (`vitest`, jsdom, `react-dom/client` and `act` from React 19, so no new test library is needed)**

- `formatQualityLine` for 16/44.1, 24/96, 24/88.2, 32/192, unknown bit depth and unknown both (2.4 to 2.7).
- `followScrollTop` (6.3) and `FollowGate` with fake timers (6.5).
- A contrast check of the background constants and text opacities (2.8, 9.8).
- `useTrackLyrics`: a stale response for a previous track is dropped (4.6), and the preview is cleared on track change (8.11).
- The Now Playing view:
  - It opens from the cover, the title and the chevron, and the controls are disabled when idle (1.1, 1.6).
  - Escape closes it without closing the inspector (1.4).
  - Focus moves into the view and returns to the opener on close (1.7, 1.8).
  - With a mocked `matchMedia`, Reduced Motion gives an opacity-only animation of 150 ms or less (1.5).
  - Opening and closing never call `engine.load`, `engine.pause` or `engine.play` (1.10).
  - Clicking a lyric line seeks (6.6).
  - Save success shows the saved lyrics and a toast, and a save failure keeps the preview (8.7, 8.10).
- Artwork:
  - `useAlbumArtwork` calls the fetch endpoint once per album, shows the captions, and ignores a late result for an earlier album (10.1, 10.15 to 10.19);
  - a cover version change makes `Cover` drop the placeholder and request `?v=<sha>` (10.13);
  - the action toast offers Undo for 10 s, and Undo calls the endpoint and resets the cover (11.1, 11.2, 11.6).
- A source scan that fails if the `nowplaying` components contain `bg-clip-text`, `drop-shadow-`, `backdrop-blur` or emoji code points (9.5).

**Manual check**

Expand and collapse at 1440 × 900 and 800 × 900, in Chrome and Safari, with Reduced Motion on and off. Then play a track with synced lyrics and a track without lyrics, find the lyrics, preview them and save them. Open the view on an album without artwork and check that the cover appears in the view, the mini player and the album grid, and that Undo removes it. The layout and visual style criteria (2.1, 3.1, 9.1 to 9.4, 9.6, 9.7) are confirmed by eye.
