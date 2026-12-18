# Requirements Document

## Introduction

The mini player at the bottom of Lossless Studio can expand into a full-screen Now Playing view. The left side shows the album artwork, a quality line such as "Hi-Res Lossless · 24-bit / 96 kHz" and the player controls. The right side shows the track's lyrics, which follow the song while it plays. When a track has no embedded lyrics, the user can look them up on LRCLIB, preview them, and save them into the audio file's tags.

When the playing track's album has no artwork, the view looks it up online as soon as it opens and embeds it into the album's files without a prompt. A toast reports the change and offers Undo.

The view must look like part of the existing app, not a generic template. It reuses the app's font, colors, hairline borders and spacing, and it adds no decoration that does not carry information.

Scope notes:

- Lyrics are written only into containers the tag editor already supports: FLAC, WAV and MP4 (ALAC). AIFF and CAF stay read-only.
- Sidecar `.lrc` files are neither read nor written.
- Only the track's title, artist, album and duration are sent to LRCLIB, and only after the user asks for lyrics. Only the album title and artist are sent to the artwork services, and only when the Now Playing view opens on an album without artwork. No audio is uploaded, which matches the local-first rule.
- Artwork is looked up only for the album that is playing in the Now Playing view. Library scans do not fetch artwork.

## Glossary

- **Mini_Player**: the existing transport bar at the bottom of the window (`Transport.tsx`).
- **Now_Playing_View**: the full-screen view that the Mini_Player expands into.
- **Artwork_Pane**: the left side of the Now_Playing_View, holding the artwork, track details, Format_Label and Player_Controls.
- **Lyrics_Pane**: the right side of the Now_Playing_View, holding the lyrics or the lyrics download controls.
- **Player_Controls**: play/pause, previous, next, shuffle, repeat, the progress bar and the volume control.
- **Current_Track**: the track the player is playing, or has loaded and paused. In A/B comparison mode it is the track on the audible deck.
- **Resolution_Tier**: "Hi-Res Lossless" when the Current_Track has more than 16 bits per sample or a sample rate above 48 kHz, and "Lossless" otherwise. It depends only on the bit depth and sample rate the file declares, not on the transcode verdict.
- **Format_Label**: a single line made of the Resolution_Tier and the Current_Track's bit depth and sample rate, for example "Hi-Res Lossless · 24-bit / 96 kHz" or "Lossless · 16-bit / 44.1 kHz".
- **Embedded_Lyrics**: lyrics stored in the audio file's tags: the Vorbis comment `LYRICS` or `UNSYNCEDLYRICS` in FLAC, an ID3 `USLT` frame in WAV, or the `©lyr` atom in MP4.
- **Synced_Lyrics**: lyrics in LRC format, where each line starts with one or more `[mm:ss.xx]` timestamps.
- **Plain_Lyrics**: lyrics without timestamps.
- **Lyric_Line**: one line of lyrics. For Synced_Lyrics it has a start time in seconds.
- **Active_Line**: the Synced_Lyrics Lyric_Line with the latest start time that is less than or equal to the playhead.
- **Lyrics_Service**: the backend module that reads Embedded_Lyrics, queries LRCLIB and parses LRC text.
- **LRCLIB**: the free lyrics database at `https://lrclib.net`, queried through its `GET /api/get` and `GET /api/search` endpoints.
- **Lyrics_Preview**: lyrics found on LRCLIB that are shown to the user but not yet saved.
- **Tag_Editor**: the existing safe tag-editing path (`backend/db/tagger.py`). It edits a copy of the file, checks that the audio payload digest and the stream properties are unchanged, and then replaces the original.
- **Writable_Container**: a container the Tag_Editor can write: FLAC, WAV or MP4.
- **Reduced_Motion**: the user's operating system setting `prefers-reduced-motion: reduce`.
- **Album**: the library's grouping of tracks by album title and album artist (the `albums` table). A track without an album tag belongs to no Album.
- **Album_Artwork**: the cover image stored for an Album in the library database, taken from a track's embedded front cover.
- **Album_Artist_Name**: the Current_Track's album artist tag, or its artist tag when the album artist is empty.
- **Artwork_Service**: the backend module that looks up, downloads, checks and applies album artwork.
- **MusicBrainz**: the open music database at `https://musicbrainz.org`, queried through its `/ws/2/release-group` search.
- **Cover_Art_Archive**: the image archive at `https://coverartarchive.org` that holds cover art for MusicBrainz release groups.
- **iTunes_Search**: Apple's public search API at `https://itunes.apple.com/search`, used when MusicBrainz and the Cover_Art_Archive have no match.
- **Applied_Artwork**: an image the Artwork_Service downloaded and embedded, identified by the SHA-256 hash of its bytes.
- **Artwork_Session_Memory**: the backend's in-memory record of Albums whose lookup found nothing or whose artwork was undone. It is cleared when the backend restarts.

## Requirements

### Requirement 1: Expand and collapse the Mini_Player

**User Story:** As a listener, I want the mini player to grow into a full-screen view, so that I can focus on the song I am playing.

#### Acceptance Criteria

1. WHEN the user activates the expand control, the artwork or the track title in the Mini_Player, THE Mini_Player SHALL open the Now_Playing_View.
2. WHEN the Now_Playing_View opens, THE Now_Playing_View SHALL animate from the Mini_Player's position and size to the full window over 300 to 450 ms.
3. WHEN the user activates the collapse control in the Now_Playing_View, THE Now_Playing_View SHALL animate back into the Mini_Player's position and size and then close.
4. WHEN the user presses the Escape key while the Now_Playing_View is open, THE Now_Playing_View SHALL close the same way as through the collapse control.
5. WHILE Reduced_Motion is enabled, THE Now_Playing_View SHALL open and close with an opacity fade of at most 150 ms and no movement or scaling.
6. WHILE no Current_Track exists, THE Mini_Player SHALL disable its expand control.
7. WHILE the Now_Playing_View is open, THE Now_Playing_View SHALL cover the library, the inspector drawer and the A/B panel, and SHALL move keyboard focus into itself.
8. WHEN the Now_Playing_View closes, THE Now_Playing_View SHALL return keyboard focus to the Mini_Player control that opened it.
9. WHILE the Now_Playing_View is open, THE Now_Playing_View SHALL keep the Space shortcut for play and pause, and the A and B shortcuts for deck switching in A/B comparison mode.
10. WHILE the Now_Playing_View is opening or closing, THE Now_Playing_View SHALL keep playback running without a gap or a restart.

### Requirement 2: Artwork_Pane content

**User Story:** As a listener who cares about audio quality, I want to see the artwork and the exact audio format of the song, so that I know what I am hearing.

#### Acceptance Criteria

1. THE Artwork_Pane SHALL show the Current_Track's album artwork as a square image, scaled to the space available and not larger than 520 px on a side.
2. IF the Current_Track has no album artwork, THEN THE Artwork_Pane SHALL show the same placeholder that the existing Cover component uses.
3. THE Artwork_Pane SHALL show the Current_Track's title, artist and album, with long values truncated at the end.
4. THE Artwork_Pane SHALL show the Format_Label for the Current_Track, with the bit depth written as "N-bit" and the sample rate in kHz (for example "24-bit / 96 kHz" or "16-bit / 44.1 kHz").
5. THE Format_Label SHALL contain only the Resolution_Tier, the bit depth and the sample rate, and SHALL NOT show the codec, the bitrate, the file size or the transcode verdict.
6. IF the Current_Track's bit depth is not known (for example, floating-point WAV), THEN THE Format_Label SHALL show the Resolution_Tier and the sample rate only.
7. IF neither the bit depth nor the sample rate of the Current_Track is known, THEN THE Artwork_Pane SHALL hide the Format_Label.
8. THE Now_Playing_View SHALL use a blurred and darkened copy of the Current_Track's artwork as its background, dark enough that body text keeps a contrast ratio of at least 4.5:1.
9. IF the Current_Track has no album artwork, THEN THE Now_Playing_View SHALL use the app's canvas color as its background.
10. WHEN the Current_Track changes while the Now_Playing_View is open, THE Now_Playing_View SHALL replace the artwork, track details, Format_Label and background with those of the new track.

### Requirement 3: Player_Controls in the Now_Playing_View

**User Story:** As a listener, I want full playback controls in the expanded view, so that I do not have to collapse it to skip or seek.

#### Acceptance Criteria

1. THE Artwork_Pane SHALL show the Player_Controls below the track details.
2. THE Player_Controls in the Now_Playing_View SHALL act on the same player state as the Mini_Player, so a change in one is shown in the other.
3. WHEN the user drags or clicks the progress bar in the Now_Playing_View, THE Now_Playing_View SHALL seek playback to the chosen position.
4. THE Player_Controls SHALL show the elapsed time and the remaining time of the Current_Track.
5. WHILE the player is in A/B comparison mode, THE Player_Controls SHALL disable shuffle, previous, next and repeat, as the Mini_Player does.
6. THE Player_Controls SHALL give every control an accessible name and a visible keyboard focus outline.

### Requirement 4: Show Embedded_Lyrics

**User Story:** As a listener, I want to read the song's lyrics next to the artwork, so that I can follow along.

#### Acceptance Criteria

1. WHEN the Now_Playing_View opens or the Current_Track changes, THE Lyrics_Pane SHALL request the Current_Track's Embedded_Lyrics from the Lyrics_Service.
2. WHEN the Lyrics_Service is asked for a track's lyrics, THE Lyrics_Service SHALL read the Embedded_Lyrics from the audio file and return them as Synced_Lyrics when they contain at least one valid LRC timestamp, or as Plain_Lyrics otherwise.
3. WHERE a FLAC file has both a `LYRICS` and an `UNSYNCEDLYRICS` comment, THE Lyrics_Service SHALL prefer the one that contains Synced_Lyrics, and otherwise use `LYRICS`.
4. WHILE the Lyrics_Pane is waiting for the Lyrics_Service, THE Lyrics_Pane SHALL show a loading placeholder in place of the lyrics.
5. WHEN the Lyrics_Service returns Plain_Lyrics, THE Lyrics_Pane SHALL show every Lyric_Line in order as static, scrollable text.
6. IF a lyrics response arrives for a track that is no longer the Current_Track, THEN THE Lyrics_Pane SHALL discard that response.
7. IF the Lyrics_Service cannot read the audio file, THEN THE Lyrics_Service SHALL respond with an error that names the problem, and THE Lyrics_Pane SHALL show that message.

### Requirement 5: Parse LRC text

**User Story:** As a listener, I want synced lyrics to be read correctly, so that the highlighted line matches what is being sung.

#### Acceptance Criteria

1. WHEN the Lyrics_Service parses LRC text, THE Lyrics_Service SHALL produce one Lyric_Line for each timestamp on each line, with the start time in seconds and the text that follows the timestamps.
2. THE Lyrics_Service SHALL accept timestamps of the form `[m:ss]`, `[mm:ss]`, `[mm:ss.x]`, `[mm:ss.xx]` and `[mm:ss.xxx]`, with minutes of any length.
3. WHEN the Lyrics_Service parses LRC text, THE Lyrics_Service SHALL apply an `[offset:N]` tag by subtracting N milliseconds from every start time and clamping the result at 0.
4. THE Lyrics_Service SHALL ignore LRC metadata tags such as `[ar:]`, `[ti:]`, `[al:]` and `[length:]`, and SHALL NOT turn them into Lyric_Lines.
5. THE Lyrics_Service SHALL return the Lyric_Lines of Synced_Lyrics sorted by start time, keeping the original order for equal start times.
6. THE Lyrics_Service SHALL keep a timestamped line with empty text as a Lyric_Line, so that pauses in the song are represented.
7. WHEN the Lyrics_Service formats a list of Lyric_Lines as LRC text, THE Lyrics_Service SHALL write each line as `[mm:ss.xx]` followed by its text, so that parsing the result gives back the same start times (to 10 ms) and texts.
8. IF a line contains text that looks like a timestamp but has seconds of 60 or more, THEN THE Lyrics_Service SHALL treat that line as text, not as a timestamp.

### Requirement 6: Follow Synced_Lyrics during playback

**User Story:** As a listener, I want the current line to be highlighted and kept in view, so that I can sing along without searching for my place.

#### Acceptance Criteria

1. WHILE the Lyrics_Pane shows Synced_Lyrics, THE Lyrics_Pane SHALL highlight the Active_Line and show the other Lyric_Lines at reduced opacity.
2. WHILE the playhead is before the first Lyric_Line's start time, THE Lyrics_Pane SHALL highlight no line.
3. WHEN the Active_Line changes, THE Lyrics_Pane SHALL scroll smoothly so that the Active_Line sits about one third from the top of the Lyrics_Pane.
4. WHILE Reduced_Motion is enabled, THE Lyrics_Pane SHALL move the Active_Line into position without animated scrolling.
5. WHEN the user scrolls the Lyrics_Pane by wheel, touch or keyboard, THE Lyrics_Pane SHALL stop following the Active_Line until 4 seconds after the last scroll or until the user activates a "Back to current line" control.
6. WHEN the user activates a Lyric_Line of Synced_Lyrics, THE Lyrics_Pane SHALL seek playback to that line's start time.
7. WHEN the user seeks with the progress bar, THE Lyrics_Pane SHALL update the Active_Line within 100 ms of the new playhead position.
8. THE Lyrics_Pane SHALL update the Active_Line from the player's playhead at least 10 times per second while playing.

### Requirement 7: Find lyrics online

**User Story:** As a listener with a song that has no lyrics, I want to look them up on the internet, so that I do not have to find and paste them by hand.

#### Acceptance Criteria

1. WHILE the Current_Track has no Embedded_Lyrics, THE Lyrics_Pane SHALL show a short message saying that the track has no lyrics and a "Find lyrics" control.
2. WHEN the user activates "Find lyrics", THE Lyrics_Service SHALL query LRCLIB `GET /api/get` with the Current_Track's title, artist, album and duration rounded to whole seconds.
3. IF LRCLIB `GET /api/get` answers 404, THEN THE Lyrics_Service SHALL query LRCLIB `GET /api/search` with the title and artist and SHALL pick the first result whose duration is within 3 seconds of the track's duration.
4. THE Lyrics_Service SHALL send a `User-Agent` header that names Lossless Studio and its version on every LRCLIB request.
5. THE Lyrics_Service SHALL send only the title, artist, album and duration to LRCLIB, and SHALL contact LRCLIB only in response to "Find lyrics".
6. WHEN LRCLIB returns a record with Synced_Lyrics, THE Lyrics_Service SHALL return the Synced_Lyrics; otherwise it SHALL return the record's Plain_Lyrics.
7. IF the Current_Track has no title or no artist, THEN THE Lyrics_Pane SHALL disable "Find lyrics" and say that the title and artist tags are needed.
8. WHILE a lookup is running, THE Lyrics_Pane SHALL show that it is searching and SHALL disable "Find lyrics".
9. IF LRCLIB has no matching record, THEN THE Lyrics_Pane SHALL say that no lyrics were found for the title and artist that were searched.
10. IF LRCLIB marks the matching record as instrumental, THEN THE Lyrics_Pane SHALL say that LRCLIB lists the track as instrumental and SHALL offer nothing to save.
11. IF LRCLIB answers 429 or 503, THEN THE Lyrics_Service SHALL report the wait time from the `Retry-After` header, and THE Lyrics_Pane SHALL show it.
12. IF LRCLIB cannot be reached within 10 seconds or answers with another error, THEN THE Lyrics_Service SHALL report that the lookup failed, and THE Lyrics_Pane SHALL show a "Try again" control.
13. WHERE the Current_Track already has Embedded_Lyrics, THE Lyrics_Pane SHALL offer a "Find other lyrics" action that runs the same lookup.

### Requirement 8: Preview and save lyrics into the song

**User Story:** As a listener, I want to check downloaded lyrics before they are written into my file, so that wrong lyrics never end up in my library.

#### Acceptance Criteria

1. WHEN a lookup returns lyrics, THE Lyrics_Pane SHALL show them as a Lyrics_Preview, following playback as in Requirement 6 if they are Synced_Lyrics.
2. WHILE a Lyrics_Preview is shown, THE Lyrics_Pane SHALL label it with the matched title, artist and album from LRCLIB and SHALL show a "Save to file" and a "Discard" control.
3. WHEN the user activates "Discard", THE Lyrics_Pane SHALL remove the Lyrics_Preview and show the track's Embedded_Lyrics, or the "Find lyrics" state if there are none.
4. WHEN the user activates "Save to file", THE Tag_Editor SHALL write the previewed lyrics into the Current_Track's file as Embedded_Lyrics: the Vorbis comment `LYRICS` for FLAC, a `USLT` frame for WAV, and the `©lyr` atom for MP4.
5. WHEN the Tag_Editor writes lyrics, THE Tag_Editor SHALL leave the audio payload digest, the stream properties, every other tag field and the embedded pictures unchanged, and SHALL leave the original file untouched if any check fails.
6. WHEN the Tag_Editor writes lyrics to a FLAC file, THE Tag_Editor SHALL remove any `UNSYNCEDLYRICS` comment so that the file holds one set of lyrics.
7. WHEN a save succeeds, THE Lyrics_Pane SHALL show the saved lyrics as Embedded_Lyrics and SHALL confirm the save with a toast.
8. WHEN a save succeeds, THE Tag_Editor SHALL update the track's stored file size and modification time so that the next scan does not re-analyze the file.
9. IF the Current_Track's container is not a Writable_Container, THEN THE Lyrics_Pane SHALL show the Lyrics_Preview without a "Save to file" control and SHALL say that lyrics cannot be saved into this file type.
10. IF a save fails, THEN THE Lyrics_Pane SHALL keep the Lyrics_Preview and show the Tag_Editor's error message.
11. WHEN the Current_Track changes while a Lyrics_Preview is shown and unsaved, THE Lyrics_Pane SHALL discard the Lyrics_Preview without saving it.
12. IF the lyrics text to save is empty, longer than 100,000 characters or contains a NUL character, THEN THE Lyrics_Service SHALL reject it with a validation error.

### Requirement 9: Layout and visual style

**User Story:** As a user, I want the expanded view to look like the rest of Lossless Studio, so that it feels designed rather than generated.

#### Acceptance Criteria

1. WHILE the window is at least 960 px wide, THE Now_Playing_View SHALL place the Artwork_Pane on the left and the Lyrics_Pane on the right, with the Artwork_Pane between 40 % and 50 % of the width.
2. WHILE the window is narrower than 960 px, THE Now_Playing_View SHALL stack the Artwork_Pane above the Lyrics_Pane in one scrollable column.
3. THE Now_Playing_View SHALL use the app's existing font family, accent color, hairline color and corner radii, and SHALL introduce no new typeface.
4. THE Now_Playing_View SHALL use the accent color only for active states (the Active_Line marker, pressed toggles and focus outlines).
5. THE Now_Playing_View SHALL NOT use emoji, gradient-filled text, glow or neon shadows, glassmorphism cards inside the view, or decorative icons that carry no information.
6. THE Now_Playing_View SHALL limit animation to the expand and collapse transition, the lyrics scroll, the Active_Line emphasis change (at most 200 ms) and control press feedback.
7. THE Lyrics_Pane SHALL show Lyric_Lines in a single left-aligned column with a line length of at most about 40 characters per line at the default text size.
8. THE Now_Playing_View SHALL keep a contrast ratio of at least 4.5:1 for the Active_Line, track details and control labels, and at least 3:1 for the dimmed Lyric_Lines.

### Requirement 10: Fetch and apply missing album artwork

**User Story:** As a listener with albums that have no cover, I want the app to find the artwork and put it into my files, so that my library and the Now Playing view show the right cover without manual work.

#### Acceptance Criteria

1. WHEN the Now_Playing_View opens, or the Current_Track changes while it is open, and the Current_Track's Album has no Album_Artwork, THE Artwork_Service SHALL look up artwork for that Album without asking the user.
2. IF the Current_Track belongs to no Album or has no Album_Artist_Name, THEN THE Artwork_Service SHALL NOT look up artwork, and THE Artwork_Pane SHALL show the placeholder.
3. WHERE an Album is recorded in the Artwork_Session_Memory, THE Artwork_Service SHALL NOT look it up automatically again.
4. WHEN the Artwork_Service looks up an Album, THE Artwork_Service SHALL search MusicBrainz release groups with the Album title and the Album_Artist_Name, take the first result with a score of at least 90, and download that release group's front image from the Cover_Art_Archive at 1200 px.
5. IF MusicBrainz has no such result or the Cover_Art_Archive has no front image for it, THEN THE Artwork_Service SHALL search iTunes_Search for albums with the Album title and the Album_Artist_Name, take the first result whose title and artist match after normalization, and download its artwork at 1200 × 1200 px.
6. THE Artwork_Service SHALL send only the Album title and the Album_Artist_Name to the artwork services.
7. THE Artwork_Service SHALL send a `User-Agent` header on every request that names Lossless Studio and its version, followed by the contact from the `LOSSLESS_CONTACT` setting when that setting is set, and SHALL send at most one MusicBrainz request per second.
8. THE Artwork_Service SHALL accept a downloaded image only when its leading bytes identify it as JPEG or PNG and it is at most 5 MiB, whatever content type the server declares.
9. WHEN the Artwork_Service accepts an image, THE Tag_Editor SHALL embed it as the front cover into every track of the Album whose container is a Writable_Container and that has no embedded picture yet: a FLAC `PICTURE` block of type 3, an ID3 `APIC` frame of type 3 in WAV, or the `covr` atom in MP4.
10. THE Tag_Editor SHALL NOT replace or remove any picture that a track already holds.
11. WHEN the Tag_Editor embeds artwork, THE Tag_Editor SHALL leave the audio payload digest, the stream properties, every tag field and the Embedded_Lyrics of each file unchanged, and SHALL leave a file untouched if any check fails for it.
12. IF embedding fails for one track, THEN THE Tag_Editor SHALL continue with the Album's other tracks.
13. WHEN the image has been accepted, THE Artwork_Service SHALL store it as the Album_Artwork, and THE application SHALL show it in the Now_Playing_View, the Mini_Player, the album grid and the track list without a rescan or a page reload.
14. IF no track of the Album has a Writable_Container, THEN THE Artwork_Service SHALL store the image as the Album_Artwork only, and THE Artwork_Pane SHALL say that the artwork is kept in the library because this file type cannot hold it.
15. WHILE a lookup is running, THE Artwork_Pane SHALL show the placeholder with the caption "Looking for artwork…".
16. IF no artwork is found, THEN THE Artwork_Service SHALL record the Album in the Artwork_Session_Memory, and THE Artwork_Pane SHALL keep the placeholder with the caption "No artwork found online".
17. IF an artwork service cannot be reached within 10 seconds, rate-limits the request or answers with a server error, THEN THE Artwork_Pane SHALL keep the placeholder with the caption "Couldn't reach artwork services", and THE Artwork_Service SHALL NOT record the Album in the Artwork_Session_Memory.
18. WHILE a lookup for an Album is running, THE Artwork_Service SHALL make any further request for the same Album wait for that lookup and return its result, without a second lookup.
19. IF a lookup's result arrives after the Current_Track has moved to a different Album, THEN THE Now_Playing_View SHALL still apply the stored Album_Artwork in the library, but SHALL NOT show that Album's caption for the new track.

### Requirement 11: Report and undo applied artwork

**User Story:** As a listener, I want to know when artwork was written into my files and be able to take it back, so that a wrong cover does not stay in my library.

#### Acceptance Criteria

1. WHEN artwork has been embedded into at least one track, THE application SHALL show a toast that names the Album and the number of tracks changed, with an Undo control that stays available for 10 seconds.
2. IF embedding failed for some of the Album's tracks, THEN THE toast SHALL also give the number of tracks that failed and the first error message.
3. WHEN the user activates Undo, THE Tag_Editor SHALL remove, from each track of the Album, the front-cover picture whose SHA-256 hash equals the Applied_Artwork's hash, using the same checks as in Requirement 10.11.
4. IF a track's front cover no longer has the Applied_Artwork's hash, THEN THE Tag_Editor SHALL leave that track unchanged during Undo.
5. WHEN Undo finishes, THE Artwork_Service SHALL clear the Album_Artwork if it still has the Applied_Artwork's hash, and SHALL record the Album in the Artwork_Session_Memory.
6. WHEN Undo finishes, THE application SHALL show the placeholder again wherever the Album's artwork was shown, and SHALL confirm the result with a toast.
