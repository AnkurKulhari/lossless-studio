import { useDeferredValue, useMemo } from "react";
import { isHiRes, isTranscode, type QualityTier } from "../lib/quality";
import { matchesSearch, searchTerms, useLibrary, type LibTrack } from "./library";
import { useUi, type AlbumFilter } from "./ui";

const byDiscTrack = (a: LibTrack, b: LibTrack) =>
  (a.disc_number ?? 0) - (b.disc_number ?? 0) ||
  (a.track_number ?? 0) - (b.track_number ?? 0) ||
  a.file_path.localeCompare(b.file_path);

export function filterTracks(items: LibTrack[], search: string, album: AlbumFilter | null): LibTrack[] {
  const terms = searchTerms(search);
  if (terms.length === 0 && !album) return items;
  let out = items;
  if (album) out = out.filter((t) => t.album_id === album.id).sort(byDiscTrack);
  if (terms.length) out = out.filter((t) => matchesSearch(t, terms));
  return out;
}

/** Library tracks after the search box and the open-album filter. */
export function useVisibleTracks(): LibTrack[] {
  const items = useLibrary((s) => s.items);
  const album = useUi((s) => s.albumFilter);
  const search = useDeferredValue(useUi((s) => s.search));
  return useMemo(() => filterTracks(items, search, album), [items, search, album]);
}

export interface Album {
  id: number;
  title: string;
  artist: string;
  year: number | null;
  tracks: LibTrack[];
  tier: QualityTier;
  duration: number;
}

export function groupAlbums(tracks: LibTrack[]): Album[] {
  const map = new Map<number, LibTrack[]>();
  for (const t of tracks) {
    if (t.album_id === null) continue;
    const list = map.get(t.album_id);
    if (list) list.push(t);
    else map.set(t.album_id, [t]);
  }
  const albums: Album[] = [];
  for (const [id, list] of map) {
    list.sort(byDiscTrack);
    const first = list[0]!;
    const ok = list.filter((t) => t.status === "ok");
    const tier: QualityTier = ok.some(isTranscode)
      ? "transcode"
      : ok.length > 0 && ok.every(isHiRes)
        ? "hires"
        : ok.length > 0
          ? "lossless"
          : "unknown";
    albums.push({
      id,
      title: first.album ?? "Unknown Album",
      artist: first.album_artist ?? first.artist ?? "Unknown Artist",
      year: first.year,
      tracks: list,
      tier,
      duration: list.reduce((sum, t) => sum + (t.duration_sec ?? 0), 0),
    });
  }
  return albums;
}

// A tab keeps its track array until the next scan or edit. Reuse its sorted
// albums and card identities too, without retaining discarded search results.
const albumsByTracks = new WeakMap<LibTrack[], Album[]>();

export function albumsFor(tracks: LibTrack[]): Album[] {
  const cached = albumsByTracks.get(tracks);
  if (cached) return cached;
  const albums = groupAlbums(tracks);
  albumsByTracks.set(tracks, albums);
  return albums;
}
