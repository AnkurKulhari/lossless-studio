import { create } from "zustand";

/** Album id -> cover hash, or "none" after the cover was removed. Bumps <Cover> image URLs. */
interface CoverStore {
  versions: Record<number, string>;
  setVersion: (albumId: number, version: string) => void;
}

export const useCovers = create<CoverStore>((set) => ({
  versions: {},
  setVersion: (albumId, version) => set((s) => ({ versions: { ...s.versions, [albumId]: version } })),
}));
