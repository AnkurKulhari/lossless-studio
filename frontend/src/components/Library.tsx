import type { ReactNode } from "react";import { AlertCircle, FolderSearch, SearchX } from "lucide-react";
import { isFacetActive } from "../lib/query";
import { useLibrary } from "../state/library";
import { useUi } from "../state/ui";
import { useAlbums, useVisibleTracks } from "../state/visible";
import { AlbumGrid } from "./AlbumGrid";
import { TopBar } from "./TopBar";
import { TrackList } from "./TrackList";

function Message({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="grid flex-1 place-items-center px-8 pb-28">
      <div className="max-w-sm text-center">
        <div className="mx-auto mb-3 grid size-12 place-items-center rounded-2xl bg-white/[0.06] text-white/50">{icon}</div>
        <h3 className="text-[15px] font-semibold text-white">{title}</h3>
        {children && <p className="mt-1 text-[12.5px] leading-snug text-white/50">{children}</p>}
        {action && <div className="mt-3">{action}</div>}
      </div>
    </div>
  );
}

function Skeleton() {
  return (
    <div className="flex-1 space-y-1 overflow-hidden px-2 py-2" aria-busy="true" aria-label="Loading library">
      {Array.from({ length: 14 }, (_, i) => (
        <div key={i} className="flex h-[52px] items-center gap-3 px-2">
          <div className="skeleton size-9 rounded" />
          <div className="flex-1 space-y-1.5">
            <div className="skeleton h-3 w-1/3 rounded" />
            <div className="skeleton h-2.5 w-1/5 rounded" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function Library() {
  const tracks = useVisibleTracks();
  const albums = useAlbums(tracks);
  const phase = useLibrary((s) => s.phase);
  const error = useLibrary((s) => s.error);
  const reload = useLibrary((s) => s.reload);
  const itemCount = useLibrary((s) => s.items.length);
  const view = useUi((s) => s.view);
  const setView = useUi((s) => s.setView);
  const albumFilter = useUi((s) => s.albumFilter);
  const search = useUi((s) => s.search);
  const facets = useUi((s) => s.facets);
  const resetFacets = useUi((s) => s.resetFacets);
  const setSearch = useUi((s) => s.setSearch);

  let body: ReactNode;
  if (phase === "error" && itemCount === 0) {
    body = (
      <Message
        icon={<AlertCircle size={22} />}
        title="Can't load your library"
        action={
          <button
            type="button"
            onClick={() => void reload()}
            className="h-8 rounded-lg bg-accent px-4 text-[13px] font-semibold text-white transition hover:brightness-110"
          >
            Try again
          </button>
        }
      >
        {error}
      </Message>
    );
  } else if (tracks.length === 0 && phase === "loading") {
    body = <Skeleton />;
  } else if (tracks.length === 0) {
    const filtered = search.trim() !== "" || isFacetActive(facets);
    body = filtered ? (
      <Message
        icon={<SearchX size={22} />}
        title="No matches"
        action={
          <button
            type="button"
            onClick={() => (setSearch(""), resetFacets())}
            className="h-8 rounded-lg bg-white/10 px-4 text-[13px] font-medium text-white transition hover:bg-white/20"
          >
            Clear search and filters
          </button>
        }
      >
        Nothing in this section matches the current search and filters.
      </Message>
    ) : (
      <Message icon={<FolderSearch size={22} />} title="Nothing here yet">
        Enter a folder in the Folder Scanner (lower left) to index and analyze your lossless files.
      </Message>
    );
  } else if (view === "albums" && !albumFilter) {
    body =
      albums.length > 0 ? (
        <AlbumGrid albums={albums} />
      ) : (
        <Message
          icon={<FolderSearch size={22} />}
          title="No albums in this selection"
          action={
            <button
              type="button"
              onClick={() => setView("list")}
              className="h-8 rounded-lg bg-white/10 px-4 text-[13px] font-medium text-white transition hover:bg-white/20"
            >
              Show as track list
            </button>
          }
        >
          These tracks have no album tag, so they can only appear in the track list.
        </Message>
      );
  } else {
    body = <TrackList tracks={tracks} />;
  }

  return (
    <>
      <TopBar shown={tracks.length} albumCount={albums.length} />
      {body}
    </>
  );
}
