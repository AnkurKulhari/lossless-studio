import { create } from "zustand";
import {
  EMPTY_FACETS,
  SECTION_DEFAULTS,
  type Facets,
  type Section,
  type SortKey,
  type SortOrder,
} from "../lib/query";

export type Collection = "Favorites" | "Playlists" | "Artists" | "History" | "Library Health";
export type Panel = "filters" | "scan" | Collection;
export type View = "albums" | "list";

export interface AlbumFilter {
  id: number;
  title: string;
}

interface UiStore {
  panel: Panel | null;
  artist: string | null;
  setPanel: (panel: Panel | null, artist?: string) => void;
  settingsOpen: boolean;
  setSettingsOpen: (open: boolean) => void;
  section: Section;
  facets: Facets;
  sort: { key: SortKey; order: SortOrder };
  view: View;
  search: string;
  albumFilter: AlbumFilter | null;
  selection: ReadonlySet<number>;
  /** Track shown in the inspector drawer; `null` closes it. */
  inspectId: number | null;
  abPanelOpen: boolean;
  batchOpen: boolean;
  /** Full-window Now Playing view. */
  nowPlayingOpen: boolean;
  nowPlayingTab: "lyrics" | "queue";
  setNowPlayingOpen: (open: boolean, tab?: "lyrics" | "queue") => void;

  setSection: (s: Section) => void;
  setFacets: (patch: Partial<Facets>) => void;
  resetFacets: () => void;
  setSort: (sort: { key: SortKey; order: SortOrder }) => void;
  setView: (v: View) => void;
  setSearch: (q: string) => void;
  openAlbum: (a: AlbumFilter | null) => void;
  setSelection: (ids: Iterable<number>) => void;
  clearSelection: () => void;
  inspect: (id: number | null) => void;
  setAbPanelOpen: (open: boolean) => void;
  setBatchOpen: (open: boolean) => void;
}

const initial = SECTION_DEFAULTS.albums;

export const useUi = create<UiStore>((set) => ({
  panel: null,
  artist: null,
  setPanel: (panel, artist) => set({ panel, artist: artist ?? null }),
  settingsOpen: false,
  setSettingsOpen: (settingsOpen) => set({ settingsOpen, panel: null, artist: null }),
  section: "albums",
  facets: EMPTY_FACETS,
  sort: initial.sort,
  view: initial.view,
  search: "",
  albumFilter: null,
  selection: new Set(),
  inspectId: null,
  abPanelOpen: false,
  batchOpen: false,
  nowPlayingOpen: false,
  nowPlayingTab: "lyrics",
  setNowPlayingOpen: (nowPlayingOpen, nowPlayingTab = "lyrics") => set({ nowPlayingOpen, nowPlayingTab }),

  setSection: (section) =>
    set((s) => ({
      section,
      sort: SECTION_DEFAULTS[section].sort,
      view: SECTION_DEFAULTS[section].view,
      albumFilter: null,
      selection: s.selection.size ? new Set<number>() : s.selection,
    })),
  setFacets: (patch) => set((s) => ({ facets: { ...s.facets, ...patch }, selection: new Set() })),
  resetFacets: () => set({ facets: EMPTY_FACETS, selection: new Set() }),
  setSort: (sort) => set({ sort, selection: new Set() }),
  setView: (view) => set(view === "albums" ? { view, albumFilter: null } : { view }),
  setSearch: (search) => set({ search }),
  openAlbum: (albumFilter) => set(albumFilter ? { albumFilter, view: "list", selection: new Set() } : { albumFilter: null }),
  setSelection: (ids) => set({ selection: new Set(ids) }),
  clearSelection: () => set({ selection: new Set() }),
  inspect: (inspectId) => set({ inspectId }),
  setAbPanelOpen: (abPanelOpen) => set({ abPanelOpen }),
  setBatchOpen: (batchOpen) => set({ batchOpen }),
}));
