# Implementation Plan: Now Playing View, Lyrics and Artwork

## Overview

The plan is built bottom-up. Backend work comes first: the USLT fix, the lyrics module, the tag-editor refactor, the LRCLIB client and routes, then the artwork service. Frontend work follows: helpers and stores, shared player controls, then the Now Playing view and its panes.

The backend is Python with `pytest` and `hypothesis`. The frontend is TypeScript and React with `vitest` and `fast-check`. Each design property maps to exactly one property test with at least 100 examples. Test tasks are marked optional with `*`.

## Tasks

- [ ] 1. Fix ID3 text frames being split into characters
  - [ ] 1.1 Wrap single-string frame text in `_normalize_tags`
    - In `backend/dsp/reader.py`, when an ID3 frame's `text` attribute is a `str` (as for `USLT`), wrap it in a list before converting values
    - _Requirements: 4.2_
  - [ ]* 1.2 Write a unit test for the USLT normalization
    - In `backend/tests/test_reader.py`, assert that a `USLT` frame with multi-line text normalizes to one value, and that `TIT2` is unchanged
    - _Requirements: 4.2_

- [ ] 2. Implement the lyrics module
  - [ ] 2.1 Implement LRC parsing, formatting and validation in `backend/db/lyrics.py`
    - Define `LyricLine`, `Lyrics`, `LyricsError`, `WRITABLE_CONTAINERS` and `MAX_LYRICS_CHARS`
    - Implement `parse_lrc` with the design's grammar:
      - accept the timestamp forms in 5.2;
      - produce one line per timestamp;
      - apply `[offset:N]` and clamp at 0;
      - skip letter-keyed metadata tags;
      - keep empty text;
      - treat seconds of 60 or more as text;
      - stable-sort by time
    - Implement `parse_lyrics` (`synced` exactly when there is at least one timestamped line), and `format_lrc` (`[mm:ss.xx] text`, with a guard space before text that looks like a timestamp)
    - Implement `normalize_lyrics_text` and `validate_lyrics_text` (rejects empty text, text over 100,000 characters and NUL)
    - _Requirements: 4.2, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8, 8.12_
  - [ ]* 2.2 Write property test for Property 1
    - **Property 1: The LRC parser matches a reference model**
    - In `backend/tests/test_lyrics.py`, generate model documents with timestamps in every accepted form, metadata tags, an optional offset, invalid-second lines and empty texts. Render each to text and compare `parse_lyrics` with the model's expected lines and kind
    - **Validates: Requirements 4.2, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.8**
  - [ ]* 2.3 Write property test for Property 2
    - **Property 2: Formatting and re-parsing LRC keeps every line**
    - In `backend/tests/test_lyrics.py`, generate lines with times from 0 to 6000 s and single-line Unicode texts, including empty texts and texts that start with brackets. Assert that `parse_lrc(format_lrc(lines))` keeps the texts and order, with times within 5 ms
    - **Validates: Requirements 5.7**
  - [ ] 2.4 Implement reading and writing embedded lyrics and picture hashes
    - In `backend/db/lyrics.py`, implement `read_embedded_lyrics`:
      - FLAC: `LYRICS` and `UNSYNCEDLYRICS`, preferring synced text;
      - WAV and AIFF: ID3 `USLT`;
      - MP4: `©lyr`
    - In the same file, implement `write_lyrics_in_place`:
      - FLAC: set `LYRICS` and delete `UNSYNCEDLYRICS`;
      - WAV: replace every `USLT` frame with one, keeping the ID3 version;
      - MP4: set `©lyr`;
      - other containers raise `LyricsError`
    - In `backend/db/tags.py`, add `embedded_picture_hashes(path)` for FLAC pictures, ID3 `APIC` and MP4 `covr`
    - _Requirements: 4.2, 4.3, 8.4, 8.6, 8.9_
  - [ ]* 2.5 Write unit tests for embedded lyrics
    - Cover all four FLAC `LYRICS` / `UNSYNCEDLYRICS` combinations, a WAV `USLT` round trip, an MP4 `©lyr` round trip using `_build_mp4` from `test_reader.py`, AIFF rejection on write, and `embedded_picture_hashes` for each container
    - _Requirements: 4.3, 8.4, 8.9_

- [ ] 3. Refactor the Tag_Editor and add saving lyrics
  - [ ] 3.1 Extract `_safe_edit` from `_edit_one` in `backend/db/tagger.py`
    - Move the lock, stat check, before-state reading, digest, scratch copy, verification of digest and stream identity, `os.replace` and `update_track_tags` into `_safe_edit(library, track_id, row, write, check)`
    - Add `FileChangedError(TagError)` for the stat mismatch
    - Re-express `batch_edit_tags` on `_safe_edit`, with the existing field read-back check as its `check`. Keep the behaviour and messages the existing tests rely on
    - _Requirements: 8.5, 8.8_
  - [ ] 3.2 Implement `save_lyrics(library, track_id, text)`
    - Validate and normalize the text, then reject non-writable containers with `LyricsError`
    - Write with `write_lyrics_in_place`
    - In `check`, assert that every `TAG_FIELDS` value and the picture hashes are unchanged, and that `read_embedded_lyrics` equals the normalized text
    - _Requirements: 8.4, 8.5, 8.6, 8.8, 8.9, 8.12_
  - [ ]* 3.3 Write property test for Property 6
    - **Property 6: Saving lyrics round-trips and changes nothing else**
    - In `backend/tests/test_lyrics_save.py`, generate FLAC and WAV files with random audio, tags, optional pictures and existing lyrics, and random valid lyrics text with `\n` and `\r\n` breaks. After `save_lyrics`, assert:
      - the lyrics read back as normalized;
      - the digest, stream identity, tag fields and picture hashes are unchanged;
      - no `UNSYNCEDLYRICS` remains in FLAC;
      - the stored `mtime` and `file_size` match the file
    - **Validates: Requirements 8.4, 8.5, 8.6**
  - [ ]* 3.4 Write example tests for save failures
    - Cover: a patched writer that alters the audio leaves the original byte-identical; a file touched after the scan raises `FileChangedError`; AIFF raises `LyricsError`; text that is empty, 100,001 characters long or contains NUL is rejected; the existing `batch_edit_tags` tests still pass
    - _Requirements: 8.5, 8.9, 8.10, 8.12_

- [ ] 4. Implement the LRCLIB client
  - [ ] 4.1 Implement `LrclibClient` in `backend/api/lrclib.py`
    - Define `Transport`, a `urllib_transport` with a 10 s timeout, `LrclibMatch`, `LookupResult`, `LrclibRateLimited(retry_after_s)` and `LrclibUnavailable`
    - Implement `lookup` as in the design:
      - `/api/get` with the four fields, the duration rounded and sent only when it is between 1 and 3600;
      - on 404, `/api/search` with the first record within 3 s;
      - instrumental detection;
      - synced lyrics preferred over plain
    - Send `User-Agent` and `Accept` on every request, serialize requests behind a lock, and keep them at least `min_interval_s` apart
    - Map a 429 or 503 to `LrclibRateLimited` using `Retry-After` (default 5 s). Map timeouts, connection errors, other statuses and non-JSON bodies to `LrclibUnavailable`
    - _Requirements: 7.2, 7.3, 7.4, 7.5, 7.6, 7.10, 7.11, 7.12_
  - [ ]* 4.2 Write property test for Property 4
    - **Property 4: Lookup requests carry exactly the track signature**
    - In `backend/tests/test_lrclib.py`, generate titles, artists, optional albums and durations, including Unicode, `&`, `?` and `#`. Record every request a fake transport receives, and assert the `User-Agent` header, the allowed query keys, the decoded values and the duration rule
    - **Validates: Requirements 7.2, 7.4, 7.5**
  - [ ]* 4.3 Write property test for Property 5
    - **Property 5: Lookup chooses the record a reference model would choose**
    - In `backend/tests/test_lrclib.py`, generate a `/api/get` outcome and a list of search records with random durations, instrumental flags and lyrics fields, and compare `lookup` with the model's choice and status
    - **Validates: Requirements 7.3, 7.6, 7.10**
  - [ ]* 4.4 Write example tests for LRCLIB errors
    - Cover: a 429 with `Retry-After: 12` gives `LrclibRateLimited(12)`; a 503 without the header gives 5 s; a transport timeout and a non-JSON 200 give `LrclibUnavailable`; two quick lookups are spaced by `min_interval_s` with a fake clock
    - _Requirements: 7.11, 7.12_

- [ ] 5. Expose lyrics through the API
  - [ ] 5.1 Add the lyrics schemas and routes
    - In `backend/api/schemas.py`, add `LyricLineOut`, `LyricsBody`, `LyricsOut`, `LrclibMatchOut`, `LyricsLookupOut` and `LyricsSaveIn`
    - In `backend/api/routes.py`, add the routes:
      - `GET /tracks/{id}/lyrics`, with `writable` computed from the sniffed container;
      - `POST /tracks/{id}/lyrics/lookup`: 422 without a title or artist, 503 with a `Retry-After` header and a message, 502 when LRCLIB is unreachable;
      - `PUT /tracks/{id}/lyrics`: 409 `FileChangedError`, 415 not writable, 422 invalid text, 500 other `TagError`
    - _Requirements: 4.1, 4.2, 4.7, 7.2, 7.7, 7.9, 7.10, 7.11, 7.12, 8.4, 8.9, 8.10, 8.12_
  - [ ] 5.2 Wire the LRCLIB client into the application
    - Add `lrclib: LrclibClient` to `AppState` in `backend/api/state.py` and create it in the `app.py` lifespan. Let `create_app` accept an injected client so tests can pass a fake transport
    - _Requirements: 7.4, 7.5_
  - [ ]* 5.3 Write API tests for lyrics
    - In `backend/tests/test_api_lyrics.py`, cover:
      - GET for FLAC with synced lyrics, WAV with plain lyrics, a file without lyrics, AIFF (`writable: false`) and an unreadable file (422);
      - a lookup that is found, not found, instrumental, rate limited and unreachable;
      - a lookup without an artist;
      - PUT followed by GET;
      - a rescan after PUT reports the file as skipped;
      - GET and a scan never call the transport
    - _Requirements: 4.2, 4.7, 7.5, 7.7, 7.9, 7.10, 7.11, 7.12, 8.4, 8.8, 8.9, 8.10, 8.12_

- [ ] 6. Checkpoint: lyrics backend
  - Run `pytest backend/tests` and make sure every test passes. Ask the user if questions arise.

- [ ] 7. Implement automatic artwork on the backend
  - [ ] 7.1 Add picture embedding and removal to `backend/db/tags.py`
    - Implement `embed_front_cover_in_place` and `remove_pictures_in_place` for FLAC (`Picture` type 3, with width and height from the PNG `IHDR` or JPEG `SOFn` header), WAV ID3 `APIC` type 3 (keeping the ID3 version) and MP4 `covr`. Other containers raise `TagError`
    - _Requirements: 10.9, 10.10, 11.3_
  - [ ] 7.2 Add `embed_album_cover` and `remove_album_cover` to `backend/db/tagger.py`
    - Run `_safe_edit` once per track and continue after a failure
    - In `check`, assert that tag fields and lyrics are unchanged and that the picture hashes changed by exactly the applied hash
    - Report a track whose hashes do not contain the applied hash as `skipped` during removal, without copying its file
    - _Requirements: 10.9, 10.10, 10.11, 10.12, 11.3, 11.4_
  - [ ] 7.3 Add album helpers to `backend/db/library.py`
    - Implement `get_album`, `album_track_ids`, `set_album_cover` and `clear_album_cover_if` (which clears only when the stored hash matches)
    - _Requirements: 10.13, 10.14, 11.5_
  - [ ] 7.4 Implement `accept_image`, `normalize_name` and `ArtworkFinder` in `backend/api/artwork.py`
    - `accept_image` accepts JPEG or PNG by magic bytes, up to 5 MiB
    - `normalize_name` applies NFKC and casefold, drops bracketed suffixes and collapses non-alphanumerics
    - `find` runs MusicBrainz (Lucene-escaped query, first score of at least 90), then the Cover Art Archive `front-1200`, then iTunes Search (normalized match, URL rewritten to `/1200x1200bb.`)
    - Build `User-Agent` from the version and `LOSSLESS_CONTACT`, keep MusicBrainz requests 1 s apart with an injectable clock, and map 429, 503, 5xx, timeouts and bad JSON to `ArtworkUnavailable`
    - _Requirements: 10.4, 10.5, 10.6, 10.7, 10.8, 10.17_
  - [ ] 7.5 Implement `ArtworkService` in `backend/api/artwork.py`
    - Implement `fetch_for_track`:
      - the `skipped`, `present` and remembered checks;
      - a per-album lock that re-checks the cover once taken;
      - session memory updates on `not_found` only;
      - embedding into writable tracks with no picture;
      - `set_album_cover`, with the status `applied` or `stored_only`
    - Implement `undo`: remove the applied hash, call `clear_album_cover_if` and remember the album
    - _Requirements: 10.1, 10.2, 10.3, 10.9, 10.12, 10.13, 10.14, 10.16, 10.17, 10.18, 11.3, 11.4, 11.5_
  - [ ] 7.6 Add the artwork routes, schemas and wiring
    - Add `TrackFailureOut`, `ArtworkFetchOut`, `ArtworkUndoIn` and `ArtworkUndoOut`
    - Add `POST /tracks/{id}/artwork/fetch` and `POST /albums/{id}/artwork/undo`
    - Add `artwork: ArtworkService` to `AppState`, built in the lifespan, and log a startup warning when `LOSSLESS_CONTACT` is unset. Let `create_app` accept an injected finder for tests
    - _Requirements: 10.1, 10.7, 10.13, 11.3, 11.5_
  - [ ]* 7.7 Write property test for Property 7
    - **Property 7: Artwork source selection matches a reference model**
    - In `backend/tests/test_artwork.py`, generate MusicBrainz results, Cover Art Archive outcomes and iTunes results served by a fake transport, and compare `ArtworkFinder.find` with the model
    - **Validates: Requirements 10.4, 10.5**
  - [ ]* 7.8 Write property test for Property 8
    - **Property 8: Artwork requests carry only the album and artist**
    - In `backend/tests/test_artwork.py`, generate album and artist names with Unicode, quotes, backslashes and Lucene operators, and assert the `User-Agent` header, the allowed query keys and the decoded values for every recorded request
    - **Validates: Requirements 10.6, 10.7**
  - [ ]* 7.9 Write property test for Property 9
    - **Property 9: Only small JPEG and PNG images are accepted**
    - In `backend/tests/test_artwork.py`, generate byte strings with optional JPEG, PNG, GIF, WebP or BMP signatures and lengths up to 6 MiB, and assert the acceptance rule and the MIME type
    - **Validates: Requirements 10.8**
  - [ ]* 7.10 Write property test for Property 10
    - **Property 10: Applying artwork fills the gaps and changes nothing else, and Undo restores the files**
    - In `backend/tests/test_artwork_embed.py`, generate albums of 1 to 6 FLAC and WAV files (some with pictures and lyrics) plus an optional AIFF file, then apply and undo through the tagger and library. Assert the picture hashes, the unchanged digests, tags and lyrics, the byte-identical AIFF file and the album cover state
    - **Validates: Requirements 10.9, 10.10, 10.11, 11.3, 11.5**
  - [ ]* 7.11 Write example and API tests for artwork
    - In `backend/tests/test_api_artwork.py`, cover:
      - `present` without network calls, and `skipped` for a missing album or artist;
      - a remembered `not_found`;
      - MusicBrainz requests 1 s apart with a fake clock;
      - one touched file while the others still get the artwork;
      - `GET /albums/{id}/cover` after `applied`;
      - an AIFF-only album giving `stored_only`;
      - a timeout and a 503 giving `unavailable`, then a fresh lookup;
      - two threads with a blocking transport calling it once;
      - Undo skipping a replaced cover;
      - Undo with a malformed hash giving 422
    - _Requirements: 10.1, 10.2, 10.3, 10.7, 10.12, 10.13, 10.14, 10.16, 10.17, 10.18, 11.4, 11.5_

- [ ] 8. Checkpoint: backend complete
  - Run `pytest backend/tests` and make sure every test passes. Ask the user if questions arise.

- [ ] 9. Build the frontend foundations
  - [ ] 9.1 Add types, API calls and the `fast-check` dev dependency
    - Add `fast-check` to `frontend/package.json` dev dependencies
    - In `api/types.ts`, add `LyricLine`, `LyricsBody`, `LyricsOut`, `LrclibMatch`, `LyricsLookupOut`, `ArtworkFetchOut` and `ArtworkUndoOut`
    - In `api/client.ts`, add `lyrics`, `lookupLyrics`, `saveLyrics`, `fetchArtwork` and `undoArtwork`, and give `coverUrl(albumId, version?)` a `?v=` parameter
    - _Requirements: 4.1, 7.2, 8.4, 10.1, 10.13, 11.3_
  - [ ] 9.2 Implement the pure helpers
    - In `lib/quality.ts`, add `resolutionTier` and `formatQualityLine` (tier, "N-bit" and "X kHz", with the unknown-value rules)
    - In `lib/lyrics.ts`, add `activeLineIndex` (binary search), `followScrollTop` (line at one third) and `FollowGate` (4 s pause)
    - In `lib/motion.ts`, add `prefersReducedMotion`, `insetFromRect` and `flipTransform`
    - Add the background darkening constants with a `contrastRatio` helper
    - _Requirements: 2.4, 2.5, 2.6, 2.7, 2.8, 6.1, 6.2, 6.3, 6.5, 1.2, 1.5, 9.8_
  - [ ]* 9.3 Write property test for Property 3
    - **Property 3: The active line is the last line that has started**
    - In `frontend/src/lib/lyrics.test.ts`, use `fast-check` with `numRuns: 200` to generate sorted line lists and playheads, and compare `activeLineIndex` with a linear scan
    - **Validates: Requirements 6.1, 6.2**
  - [ ]* 9.4 Write unit tests for the helpers
    - Cover `formatQualityLine` for 16/44.1, 24/96, 24/88.2, 32/192, an unknown bit depth and both unknown; `followScrollTop`; `FollowGate` with fake timers; `insetFromRect`; and the contrast of the background constants against white and 40 % white text
    - _Requirements: 2.4, 2.5, 2.6, 2.7, 2.8, 6.3, 6.5, 9.8_
  - [ ] 9.5 Add the UI state for the view, cover versions and action toasts
    - In `state/ui.ts`, add `nowPlayingOpen`, `setNowPlayingOpen` (a no-op without a current track) and an opener element ref
    - Add `state/covers.ts` with `useCoverVersions` and `setCoverVersion`
    - Extend `state/toasts.ts` with `action` and `durationMs`, and render the action button in `components/Toasts.tsx`
    - Make `components/Cover.tsx` use the version: clear `missing`, append `?v=` to the URL, and show the placeholder for `"none"`
    - _Requirements: 1.1, 1.6, 1.8, 10.13, 11.1, 11.6_

- [ ] 10. Share the player controls and add the expand entry points
  - [ ] 10.1 Extract `components/PlayerControls.tsx` from `Transport.tsx`
    - Move `IconButton`, `Progress` and `VolumeControl` into it and add `TransportButtons`, with `size: "compact" | "large"`, accessible names and comparison-mode disabling
    - Make `Transport` use the compact size with no visual change
    - _Requirements: 3.2, 3.3, 3.4, 3.5, 3.6_
  - [ ] 10.2 Add the expand entry points to the mini player
    - Make the cover and title block a button labelled "Open Now Playing", and add a `ChevronUp` expand button. Both are disabled while idle, and both record the opener and call `setNowPlayingOpen(true)`
    - Add `id="mini-player"` and `id="mini-player-cover"` for the animation
    - _Requirements: 1.1, 1.6, 1.8_

- [ ] 11. Build the Now Playing view
  - [ ] 11.1 Implement the `NowPlayingView` shell
    - In `components/nowplaying/NowPlayingView.tsx`, render a `role="dialog" aria-modal` `fixed inset-0 z-50` overlay in `App` after `<main>`
    - Animate opening with `clip-path` from the mini player's rect (380 ms) and closing in reverse (320 ms). Use a 120 ms opacity fade with Reduced Motion, and skip the animation when `element.animate` is missing
    - Add the collapse button, a capture-phase Escape handler that stops propagation, a focus trap, focus restore to the opener, and the two-column and stacked layouts at 960 px
    - Never call the audio engine on open or close
    - _Requirements: 1.2, 1.3, 1.4, 1.5, 1.7, 1.8, 1.9, 1.10, 9.1, 9.2, 9.3, 9.6_
  - [ ] 11.2 Implement `ArtworkPane` and the background
    - Show the `Cover` artwork (at most 520 px, with a FLIP move from `#mini-player-cover` on open), the title, artist and album with truncation, and the `formatQualityLine` text
    - Add `PlayerControls size="large"` and the artwork caption slot
    - Add the blurred and darkened artwork background, falling back to the canvas color, and update everything when the current track changes
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 2.10, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 9.3, 9.4, 9.5_
  - [ ] 11.3 Implement the `useTrackLyrics` hook
    - Manage the `Embedded` and `Lookup` states from the design, with a request token per track id
    - Drop stale responses, clear the preview on track change, and expose `findLyrics`, `discard` and `save`
    - After a successful save, show the saved lyrics as embedded and show a success toast
    - _Requirements: 4.1, 4.4, 4.6, 7.8, 8.3, 8.7, 8.10, 8.11_
  - [ ] 11.4 Implement `SyncedLines`
    - Render each line as a button: 28 px semibold, `max-w-[40ch]`, active line white, others at 40 %, a 2 px accent bar, "· · ·" for empty lines, and a 180 ms transition
    - Follow `usePlayhead` with `activeLineIndex`, scroll to `followScrollTop` (smooth, or instant with Reduced Motion), pause following through `FollowGate` on wheel, touch and key scrolling, and show "Back to current line"
    - Seek on click
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.8, 9.4, 9.6, 9.7, 9.8_
  - [ ] 11.5 Implement `LyricsPane`
    - Render the states: loading, plain lyrics, synced lyrics, no lyrics (with "Find lyrics" and the LRCLIB note), and the disabled state without a title or artist
    - Render the lookup states: searching, not found, instrumental, busy (with the wait time) and failed (with "Try again")
    - Render the preview with the match label and "Save to file" and "Discard" ("Save to file" is hidden when `writable` is false, with the file-type note), "Find other lyrics", and the save error message
    - _Requirements: 4.4, 4.5, 4.7, 7.1, 7.7, 7.8, 7.9, 7.10, 7.11, 7.12, 7.13, 8.1, 8.2, 8.3, 8.9, 8.10, 9.5_
  - [ ] 11.6 Implement `useAlbumArtwork` and wire it into the view
    - Call `api.fetchArtwork` once per album id per page session while the view is open
    - Set the captions for the running, not found, unavailable and stored-only states, ignoring results for an earlier album
    - Update `setCoverVersion`, and show the success toast with Undo (10 s), including any failure count and first error
    - On Undo, call `api.undoArtwork`, set the version to `"none"` and confirm with a toast
    - _Requirements: 10.1, 10.2, 10.13, 10.14, 10.15, 10.16, 10.17, 10.19, 11.1, 11.2, 11.6_
  - [ ]* 11.7 Write tests for the view shell
    - In `frontend/src/components/nowplaying/NowPlayingView.test.tsx`, using `react-dom/client` and `act` in jsdom, cover:
      - opening from the cover, the title and the chevron, and the disabled controls while idle;
      - Escape closing the view while the inspector stays open;
      - focus moving into the view and back to the opener;
      - an opacity-only animation of 150 ms or less with a mocked Reduced Motion `matchMedia`;
      - no engine `load`, `play` or `pause` calls on open or close;
      - shuffle state agreeing between the two control sets
    - _Requirements: 1.1, 1.4, 1.5, 1.6, 1.7, 1.8, 1.10, 3.2_
  - [ ]* 11.8 Write tests for the lyrics pane
    - Cover:
      - a stale response for a previous track being dropped;
      - the preview being cleared on track change;
      - a click on a line seeking;
      - a successful save showing the embedded lyrics and a toast;
      - a failed save keeping the preview with the message;
      - a non-writable track hiding "Save to file";
      - a track without an artist disabling "Find lyrics"
    - _Requirements: 4.6, 6.6, 7.7, 8.7, 8.9, 8.10, 8.11_
  - [ ]* 11.9 Write tests for artwork and the style rules
    - Cover:
      - `useAlbumArtwork` fetching once per album, showing each caption and ignoring a late result;
      - `Cover` requesting `?v=<sha>` after a version change;
      - the Undo toast's 10 s lifetime and its call to the endpoint;
      - a source scan of `components/nowplaying/` that fails on `bg-clip-text`, `drop-shadow-`, `backdrop-blur` or emoji code points
    - _Requirements: 9.5, 10.1, 10.13, 10.15, 10.16, 10.17, 10.19, 11.1, 11.6_

- [ ] 12. Final checkpoint
  - Run `pytest backend/tests`, then `npm test` and `npx tsc -b --noEmit` in `frontend`, and make sure everything passes. Ask the user to check the view by hand:
    - expand and collapse at 1440 × 900 and 800 × 900 in Chrome and Safari, with Reduced Motion on and off;
    - follow synced lyrics, and find, preview and save lyrics;
    - open an album without artwork and use Undo.

## Notes

- Tasks marked `*` are optional tests and can be skipped for a faster first version. The design properties are listed with each property task.
- The only new dependency is `fast-check`, a frontend dev dependency. The backend uses `urllib.request` from the standard library for LRCLIB, MusicBrainz, the Cover Art Archive and iTunes.
- Set `LOSSLESS_CONTACT` (an email address or URL) before using artwork lookups, because MusicBrainz asks clients to identify a contact.
- Lyrics and artwork are written only into FLAC, WAV and MP4 files, always through the copy, check and replace path in `tagger.py`.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1", "4.1", "9.1"] },
    { "id": 1, "tasks": ["1.2", "2.2", "2.3", "2.4", "4.2", "4.3", "4.4", "9.2", "9.5", "11.3"] },
    { "id": 2, "tasks": ["2.5", "3.1", "7.1", "7.3", "7.4", "9.3", "9.4", "10.1"] },
    { "id": 3, "tasks": ["3.2", "7.2", "7.7", "7.8", "7.9", "10.2", "11.4"] },
    { "id": 4, "tasks": ["3.3", "3.4", "5.1", "7.5", "11.1"] },
    { "id": 5, "tasks": ["5.2", "7.6", "7.10", "11.2", "11.5"] },
    { "id": 6, "tasks": ["5.3", "7.11", "11.6", "11.7", "11.8"] },
    { "id": 7, "tasks": ["6", "11.9"] },
    { "id": 8, "tasks": ["8"] },
    { "id": 9, "tasks": ["12"] }
  ]
}
```
