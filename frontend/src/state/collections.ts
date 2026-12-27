import { create } from "zustand";
import type { Track } from "../api/types";
import { toast } from "./toasts";

export type Favorite = "songs" | "albums" | "artists";
export interface Playlist {
  name: string;
  paths: string[];
  rules?: SmartRules;
}

export interface SmartRules {
  genre: string;
  sampleRate: number | null;
  minDr: number | null;
  history: "any" | "unplayed" | "played" | "repeated";
}

function validRules(r: SmartRules) {
  return r && typeof r.genre === "string" &&
    (r.sampleRate === null || (Number.isSafeInteger(r.sampleRate) && r.sampleRate > 0)) &&
    (r.minDr === null || (Number.isSafeInteger(r.minDr) && r.minDr >= 0)) &&
    ["any", "unplayed", "played", "repeated"].includes(r.history) &&
    !!(r.genre.trim() || r.sampleRate || r.minDr !== null || r.history !== "any");
}

export function smartTracks(catalog: Track[], rules: SmartRules, plays: ReadonlyMap<string, { count: number }>): Track[] {
  const genre = rules.genre.trim().toLowerCase();
  return catalog.filter((t) => {
    if (t.status !== "ok" || (genre && t.genre?.trim().toLowerCase() !== genre)) return false;
    if (rules.sampleRate !== null && t.sample_rate !== rules.sampleRate) return false;
    if (rules.minDr !== null && (t.dr_score === null || t.dr_score < rules.minDr)) return false;
    const count = plays.get(t.file_path)?.count ?? 0;
    switch (rules.history) {
      case "unplayed": return count === 0;
      case "played": return count > 0;
      case "repeated": return count > 1;
      case "any": return true;
    }
  });
}

interface Collections {
  favorites: Record<Favorite, string[]>;
  playlists: Playlist[];
}

const key = "lossless-studio.collections.v1";
const strings = (xs: unknown): xs is string[] => Array.isArray(xs) && xs.every((x) => typeof x === "string");

function readCollections(): Collections {
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const { favorites, playlists } = JSON.parse(raw) as Collections;
      if (!strings(favorites.songs) || !strings(favorites.albums) || !strings(favorites.artists) ||
          !Array.isArray(playlists) || !playlists.every((p) => typeof p.name === "string" && strings(p.paths) &&
            (p.rules === undefined || (validRules(p.rules) && !p.paths.length)))) {
        throw new Error("Invalid saved collections");
      }
      return { favorites, playlists };
    }
  } catch (err) {
    toast.error("Could not read favorites and playlists. " + String(err));
  }
  return { favorites: { songs: [], albums: [], artists: [] }, playlists: [] };
}

export const useCollections = create<Collections>(() => readCollections());

function save(change: Partial<Collections>): boolean {
  try {
    localStorage.setItem(key, JSON.stringify({ ...useCollections.getState(), ...change }));
    useCollections.setState(change);
    return true;
  } catch (err) {
    toast.error("Could not save changes. " + String(err));
    return false;
  }
}

export function toggleFavorite(kind: Favorite, value: string) {
  const { favorites } = useCollections.getState();
  const list = favorites[kind];
  save({ favorites: { ...favorites, [kind]: list.includes(value) ? list.filter((v) => v !== value) : [...list, value] } });
}

export function savePlaylist(playlist: Playlist, previous?: Playlist): boolean {
  const { playlists } = useCollections.getState();
  const name = playlist.name.trim();
  if (!name || playlists.some((p) => p !== previous && p.name.toLowerCase() === name.toLowerCase())) {
    toast.error(name ? "A playlist with that name already exists." : "Enter a playlist name.");
    return false;
  }
  if (playlist.rules !== undefined && !validRules(playlist.rules)) {
    toast.error("Choose at least one valid playlist rule.");
    return false;
  }
  const next = playlist.rules ? { name, paths: [], rules: playlist.rules } : { name, paths: playlist.paths };
  return save({ playlists: previous ? playlists.map((p) => p === previous ? next : p) : [...playlists, next] });
}

export function deletePlaylist(playlist: Playlist) {
  return save({ playlists: useCollections.getState().playlists.filter((p) => p !== playlist) });
}

export function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return items;
  const copy = items.slice();
  copy.splice(to, 0, ...copy.splice(from, 1));
  return copy;
}
