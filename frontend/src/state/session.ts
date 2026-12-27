import type { Track } from "../api/types";
import { engine } from "../audio/engine";
import { useLibrary } from "./library";
import { usePlayer, type PlaybackSession } from "./player";
import { usePreferences } from "./preferences";
import { toast } from "./toasts";

const sessionKey = "lossless-studio.session.v1";
const positionKey = sessionKey + ".position";

export function readSession(tracks: Track[]): PlaybackSession | null {
  try {
    const raw = localStorage.getItem(sessionKey);
    if (!raw) return null;
    const { paths, order, repeat } = JSON.parse(raw) as { paths: string[]; order?: number[]; repeat: PlaybackSession["repeat"] };
    const [index, time] = JSON.parse(localStorage.getItem(positionKey) ?? "[0,0]");
    if (!Array.isArray(paths) || !Number.isInteger(index) || index < 0 || index >= paths.length ||
        !["off", "all", "one"].includes(repeat)) throw new Error("Invalid playback session");
    const library = new Map(tracks.map((t) => [t.file_path, t]));
    const entries = paths.map((path) => {
      const track = library.get(path);
      return track && { ...track };
    });
    const present = (t: Track | undefined): t is Track => !!t;
    const queue = entries.filter(present);
    if (!queue.length) return null;
    const shuffle = Array.isArray(order) && order.length === entries.length && new Set(order).size === order.length &&
      order.every((n) => Number.isInteger(n) && n >= 0 && n < entries.length);
    const ordered = shuffle ? order.map((i) => entries[i]).filter(present) : queue;
    const current = entries[index];
    const seconds = current && Number.isFinite(time) && time > 0 && time < (current.duration_sec ?? Infinity) ? time : 0;
    return { queue, ordered, repeat, shuffle, index: Math.min(entries.slice(0, index).filter(present).length, queue.length - 1), seconds };
  } catch (err) {
    toast.error("Could not restore playback. " + String(err));
    return null;
  }
}

export function connectSession() {
  let failed = false;
  const write = (key: string, value: unknown) => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      failed = false;
    } catch (err) {
      if (!failed) toast.error("Could not save playback. " + String(err));
      failed = true;
    }
  };

  const restore = () => {
    const { catalog } = useLibrary.getState();
    if (!catalog || usePlayer.getState().nowPlaying || !usePreferences.getState().restoreSession) return;
    const session = readSession(catalog);
    if (session) {
      usePlayer.getState().restore(session);
      if (!failed) write(positionKey, [session.index, session.seconds]);
    }
  };
  restore();
  const unsubscribeLibrary = useLibrary.subscribe((s, prev) => {
    if (s.catalog !== prev.catalog) restore();
  });

  const savePosition = () => {
    const { index, queue } = usePlayer.getState();
    const state = engine.getState();
    if (state.mode === "single" && state.trackId === queue[index]?.id && !failed) {
      write(positionKey, [index, engine.getCurrentTime()]);
    }
  };
  // Store the large queue only on edits. Track changes and seeks need just two numbers.
  const unsubscribePlayer = usePlayer.subscribe(({ queue, ordered, index, repeat, shuffle, nowPlaying }, prev) => {
    if (!queue.length || nowPlaying?.id !== queue[index]?.id) return;
    if (queue !== prev.queue || repeat !== prev.repeat || shuffle !== prev.shuffle) {
      const positions = shuffle ? new Map(queue.map((t, i) => [t, i])) : null;
      write(sessionKey, { paths: queue.map((t) => t.file_path), order: positions && ordered.map((t) => positions.get(t)), repeat });
    }
    if (!failed && (index !== prev.index || nowPlaying !== prev.nowPlaying)) {
      write(positionKey, [index, nowPlaying === prev.nowPlaying ? engine.getCurrentTime() : 0]);
    }
  });
  let playing = engine.getState().playing;
  const unsubscribeEngine = engine.subscribe(() => {
    const state = engine.getState();
    if (playing && !state.playing) savePosition();
    playing = state.playing;
  });
  const unsubscribeSeek = engine.onSeek(savePosition);
  const timer = window.setInterval(() => { if (playing) savePosition(); }, 2000);
  window.addEventListener("pagehide", savePosition);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("pagehide", savePosition);
    unsubscribeLibrary();
    unsubscribePlayer();
    unsubscribeEngine();
    unsubscribeSeek();
  };
}
