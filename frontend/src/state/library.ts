import { create } from "zustand";
import { api } from "../api/client";
import type { TagUpdate, Track } from "../api/types";
import { buildTrackParams, isFacetActive, type Section } from "../lib/query";
import { trackTitle } from "../lib/quality";
import { useUi } from "./ui";

/** A track plus a lowercase string that search matches against. */
export type LibTrack = Track & { searchKey: string };

export function enrich(t: Track): LibTrack {
  const key = [trackTitle(t), t.artist, t.album_artist, t.album, t.genre, t.year, t.codec]
    .filter((v) => v != null && v !== "")
    .join("\u0001")
    .toLowerCase();
  return { ...t, searchKey: key };
}

export function matchesSearch(t: LibTrack, terms: string[]): boolean {
  return terms.every((term) => t.searchKey.includes(term));
}

export const searchTerms = (q: string): string[] => q.toLowerCase().split(/\s+/).filter(Boolean);

type Phase = "idle" | "loading" | "done" | "error";

interface LibraryStore {
  items: LibTrack[];
  /** Last complete unfiltered result, shared by collections and session restore. */
  catalog: LibTrack[] | null;
  total: number;
  phase: Phase;
  error: string | null;
  /** Fetch every page for the current section, facets and sort. */
  reload: (opts?: { silent?: boolean; navigate?: boolean }) => Promise<void>;
  /** Apply successful tag edits locally so the list updates before the next reload. */
  patchTags: (ids: number[], tags: TagUpdate) => void;
}

let generation = 0;
let controller: AbortController | null = null;
// Keep only the last completed query per tab. Scans and edits invalidate all tabs.
const sections = new Map<Section, { query: string; items: LibTrack[] }>();

export const useLibrary = create<LibraryStore>((set, get) => ({
  items: [],
  catalog: null,
  total: 0,
  phase: "idle",
  error: null,

  reload: async ({ silent = false, navigate = false } = {}) => {
    const gen = ++generation;
    controller?.abort();
    const ctl = (controller = new AbortController());
    const { section, facets, sort } = useUi.getState();
    const full = section !== "hires" && section !== "flagged" && !isFacetActive(facets);
    if (!navigate) {
      sections.clear();
      // Keep playlist selections and rule edits mounted during background rescans.
      if (!silent || !full) set({ catalog: null });
    }
    const params = buildTrackParams(section, facets, sort, 0);
    if (!params) {
      set({ items: [], total: 0, phase: "done", error: null });
      return;
    }
    const query = params.toString();
    const cached = sections.get(section);
    if (cached?.query === query) {
      set({ items: cached.items, total: cached.items.length, phase: "done", error: null });
      return;
    }

    if (silent) set({ phase: "loading" });
    else set({ items: [], total: 0, phase: "loading", error: null });

    const acc: LibTrack[] = [];
    let offset = 0;
    let total = Infinity;
    try {
      while (offset < total) {
        params.set("offset", String(offset));
        const page = await api.listTracks(params, ctl.signal);
        if (gen !== generation) return;
        total = page.total;
        if (page.items.length === 0) break;
        for (const t of page.items) acc.push(enrich(t));
        offset += page.items.length;
        if (!silent && offset < total) set({ items: [...acc], total });
      }
      if (gen !== generation) return;
      sections.set(section, { query, items: acc });
      set({ items: acc, catalog: full ? acc : get().catalog, total: acc.length, phase: "done", error: null });
    } catch (err) {
      if (gen !== generation || (err instanceof DOMException && err.name === "AbortError")) return;
      set({ phase: "error", error: err instanceof Error ? err.message : String(err) });
    }
  },

  patchTags: (ids, tags) => {
    sections.clear();
    const idSet = new Set(ids);
    const update = (t: LibTrack) => {
      if (!idSet.has(t.id)) return t;
      const next = { ...t, ...tags } as Track;
      if ("date" in tags) {
        const m = typeof tags.date === "string" ? /^(\d{4})/.exec(tags.date) : null;
        next.year = m ? Number(m[1]) : null;
      }
      return enrich(next);
    };
    const { items, catalog } = get();
    const updated = items.map(update);
    set({ items: updated, catalog: catalog === items ? updated : catalog?.map(update) ?? null });
  },
}));
