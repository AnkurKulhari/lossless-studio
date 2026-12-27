import { coverUrl } from "../api/client";
import { trackArtist, trackTitle } from "../lib/quality";
import { useCovers } from "../state/covers";
import { usePlayer } from "../state/player";
import { toast } from "../state/toasts";
import { engine } from "./engine";

type Command = "play" | "pause" | "toggle" | "next" | "previous" | "seek";

function control(action: Command, position?: number) {
  const player = usePlayer.getState();
  if (!player.nowPlaying) return;
  const { playing } = engine.getState();
  switch (action) {
    case "play": if (!playing) player.togglePlay(); break;
    case "pause": if (playing) player.togglePlay(); break;
    case "toggle": player.togglePlay(); break;
    case "next": player.next(); break;
    case "previous": player.prev(); break;
    case "seek": if (position != null && Number.isFinite(position)) player.seek(position); break;
  }
}

export function connectMedia() {
  const native = navigator.platform.startsWith("Mac") && (window as Window & {
    __TAURI_INTERNALS__?: { invoke(command: string, args: object): Promise<void> };
  }).__TAURI_INTERNALS__;
  const session = native ? undefined : navigator.mediaSession;
  if (!native && !session) return;
  const onCommand = (event: Event) => {
    const { action, position } = (event as CustomEvent<{ action: Command; position: number }>).detail;
    control(action, position);
  };
  const handlers: [MediaSessionAction, Command][] = [
    ["play", "play"], ["pause", "pause"], ["nexttrack", "next"], ["previoustrack", "previous"], ["seekto", "seek"],
  ];
  if (native) window.addEventListener("studio-media", onCommand);
  const installed: MediaSessionAction[] = [];
  if (session) {
    for (const [key, command] of handlers) {
      try {
        session.setActionHandler(key, (details) => control(command, details.seekTime));
        installed.push(key);
      } catch (err) {
        if (!(err instanceof DOMException && err.name === "NotSupportedError")) throw err;
      }
    }
  }

  // Publish changes and seeks only. The OS advances the elapsed time between updates.
  let active = false;
  let lastMetadata = "";
  const publish = () => {
    const track = usePlayer.getState().nowPlaying;
    const state = engine.getState();
    if (!track || state.trackId !== track.id) return;
    if (state.playing) active = true;
    if (!active) return;
    const version = track.album_id == null ? undefined : useCovers.getState().versions[track.album_id];
    const albumId = version === "none" ? null : track.album_id;
    const duration = state.duration || track.duration_sec || 0;
    const position = Math.max(0, Math.min(engine.getCurrentTime(), duration));
    const metadata = { title: trackTitle(track), artist: trackArtist(track), album: track.album ?? "" };
    if (native) {
      void native.invoke("update_media", {
        ...metadata, albumId, version: version ?? null, duration, position,
        playing: state.playing, comparing: state.mode === "compare",
      }).catch((err) => toast.error("Could not update macOS playback controls. " + String(err)));
    } else if (session) {
      const key = JSON.stringify([metadata, albumId, version]);
      if (key !== lastMetadata && typeof MediaMetadata !== "undefined") {
        session.metadata = new MediaMetadata({
          ...metadata, artwork: albumId == null ? [] : [{ src: coverUrl(albumId, version, true) }],
        });
        lastMetadata = key;
      }
      session.playbackState = state.playing ? "playing" : "paused";
      session.setPositionState?.(duration > 0 ? { duration, position, playbackRate: 1 } : {});
    }
  };
  const offState = engine.subscribe(publish);
  const offTrack = usePlayer.subscribe((next, prev) => {
    if (next.nowPlaying !== prev.nowPlaying) publish();
  });
  const offSeek = engine.onSeek(publish);
  const offCover = useCovers.subscribe((next, prev) => {
    const id = usePlayer.getState().nowPlaying?.album_id;
    if (id != null && next.versions[id] !== prev.versions[id]) publish();
  });
  publish();
  return () => {
    offState();
    offTrack();
    offSeek();
    offCover();
    window.removeEventListener("studio-media", onCommand);
    if (session) {
      for (const action of installed) session.setActionHandler(action, null);
      session.metadata = null;
      session.playbackState = "none";
    }
  };
}
