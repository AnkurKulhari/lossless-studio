import { create } from "zustand";
import { engine } from "../audio/engine";
import type { Track } from "../api/types";
import { usePlayer } from "./player";
import { usePreferences } from "./preferences";
import { toast } from "./toasts";

const key = "lossless-studio.history.v1";
type Plays = Map<string, { count: number; lastPlayed: number }>;

function readHistory(): Plays {
  try {
    const plays: Plays = new Map(JSON.parse(localStorage.getItem(key) ?? "[]"));
    for (const [path, entry] of plays) {
      if (typeof path !== "string" || !Number.isSafeInteger(entry.count) || entry.count <= 0 ||
          !Number.isFinite(entry.lastPlayed)) throw new Error("Invalid listening history");
    }
    return plays;
  } catch (err) {
    toast.error("Could not read listening history. " + String(err));
    return new Map();
  }
}

export const useHistory = create<{ plays: Plays }>(() => ({ plays: readHistory() }));

function save(plays: Plays) {
  try {
    if (plays.size) localStorage.setItem(key, JSON.stringify([...plays]));
    else localStorage.removeItem(key);
    useHistory.setState({ plays });
  } catch (err) {
    toast.error("Could not save listening history. " + String(err));
  }
}

export function clearHistory() {
  save(new Map());
}

export function connectHistory() {
  return engine.on("started", (id) => {
    const track = usePlayer.getState().nowPlaying;
    if (!track || track.id !== id || !usePreferences.getState().recordHistory) return;
    const plays = new Map(useHistory.getState().plays);
    const count = (plays.get(track.file_path)?.count ?? 0) + 1;
    plays.set(track.file_path, { count, lastPlayed: Date.now() });
    save(plays);
  });
}

export function playedTracks<T extends Track>(tracks: T[], plays: Plays, order: "recent" | "most"): T[] {
  return tracks.filter((track) => plays.has(track.file_path)).sort((a, b) => {
    const left = plays.get(a.file_path)!;
    const right = plays.get(b.file_path)!;
    return (order === "most" ? right.count - left.count : 0) || right.lastPlayed - left.lastPlayed;
  });
}
