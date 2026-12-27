import { Ellipsis, Heart, ListEnd, ListPlus, ListStart, Plus, Tags, UserRound } from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";
import type { Track } from "../api/types";
import { trackArtist, trackTitle } from "../lib/quality";
import { savePlaylist, toggleFavorite, useCollections, type Favorite, type Playlist } from "../state/collections";
import { usePlayer } from "../state/player";
import { useUi } from "../state/ui";
import { toast } from "../state/toasts";

export function HeartButton({ kind, value, label, overlay = false }: {
  kind: Favorite; value: string; label: string; overlay?: boolean;
}) {
  const active = useCollections((s) => s.favorites[kind].includes(value));
  const title = (active ? "Unfavorite " : "Favorite ") + label;
  return (
    <button type="button" aria-label={title} title={title} aria-pressed={active}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => { e.stopPropagation(); toggleFavorite(kind, value); }}
      className={"grid shrink-0 place-items-center rounded-full transition hover:bg-white/10 " +
        (overlay ? "size-8 bg-black/60 hover:bg-black/80 " : "size-6 ") +
        (active ? "text-rose-400" : "text-white/55 hover:text-white " + (overlay ? "opacity-0 group-hover:opacity-100 focus-visible:opacity-100" : ""))}>
      <Heart size={15} fill={active ? "currentColor" : "none"} />
    </button>
  );
}

export function PlaylistForm({ initial = "", onSave }: { initial?: string; onSave: (name: string) => boolean }) {
  const [name, setName] = useState(initial);
  return (
    <form className="flex min-w-0 items-center gap-2" onSubmit={(e) => {
      e.preventDefault();
      if (onSave(name.trim())) setName("");
    }}>
      <input aria-label="Playlist name" placeholder="Playlist name" value={name} maxLength={120}
        onChange={(e) => setName(e.target.value)}
        className="h-8 min-w-0 flex-1 rounded-lg bg-black/25 px-2.5 text-[13px] ring-1 ring-white/10 focus:ring-white/35" />
      <button type="submit" disabled={!name.trim()} aria-label={initial ? "Save name" : "Create playlist"}
        className="flex h-8 items-center gap-1 rounded-lg bg-white px-2 text-xs font-semibold text-black disabled:opacity-40">
        {initial ? "Save" : <><Plus size={14} /> Create</>}
      </button>
    </form>
  );
}

const option = "flex w-full items-center gap-2.5 rounded-lg p-2 text-left hover:bg-white/10";

function Actions({ tracks, close }: { tracks: Track[]; close: () => void }) {
  const { favorites, playlists } = useCollections();
  const enqueue = usePlayer((s) => s.enqueue);
  const first = tracks[0]!;
  const artist = trackArtist(first);
  const paths = tracks.map((t) => t.file_path);
  const add = (name: string, previous?: Playlist) => {
    if (!savePlaylist({ name, paths: [...(previous?.paths ?? []), ...paths] }, previous)) return false;
    toast.success("Added to " + name);
    close();
    return true;
  };
  return (
    <>
      <div className="truncate px-2 pb-2 font-semibold">{tracks.length === 1 ? trackTitle(first) : tracks.length + " songs"}</div>
      <button type="button" className={option} onClick={() => { enqueue(tracks, true); close(); }}><ListStart size={16} /> Play Next</button>
      <button type="button" className={option} onClick={() => { enqueue(tracks); close(); }}><ListEnd size={16} /> Add to Queue</button>
      {tracks.length === 1 && (
        <button type="button" className={option} onClick={() => {
          close();
          const ui = useUi.getState();
          ui.setSelection([first.id]);
          ui.setBatchOpen(true);
        }}><Tags size={16} /> Edit metadata</button>
      )}
      {tracks.every((t) => trackArtist(t) === artist) && artist !== "Unknown Artist" && (
        <>
          <button type="button" className={option} onClick={() => { close(); useUi.getState().setPanel("Artists", artist); }}>
            <UserRound className="shrink-0" size={15} /><span className="truncate">View artist · {artist}</span>
          </button>
          <button type="button" className={option} onClick={() => { toggleFavorite("artists", artist); close(); }}>
            <Heart className="shrink-0" size={15} />
            <span className="truncate">{favorites.artists.includes(artist) ? "Unfavorite " : "Favorite "}{artist}</span>
          </button>
        </>
      )}
      <div className="mt-1 border-t border-white/10 px-2 py-2 text-xs text-white/50">Add to playlist</div>
      {playlists.filter((p) => !p.rules).map((p) => (
        <button type="button" key={p.name} className={option} onClick={() => add(p.name, p)}>
          <ListPlus className="shrink-0" size={16} /><span className="truncate">{p.name}</span>
        </button>
      ))}
      <div className="p-1"><PlaylistForm onSave={add} /></div>
    </>
  );
}

export function TrackActions({ tracks, label, overlay = false }: { tracks: Track[]; label: string; overlay?: boolean }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  return (
    <>
      <button type="button" aria-label={"Actions for " + label} title="Queue, playlists and artist favorites"
        disabled={!tracks.length} aria-expanded={!!anchor} onClick={(e) => {
          e.stopPropagation();
          setAnchor(e.currentTarget.getBoundingClientRect());
        }}
        className={"grid shrink-0 place-items-center rounded-full hover:text-white " +
          (overlay ? "size-8 bg-black/60 opacity-0 group-hover:opacity-100 hover:bg-black/80 focus-visible:opacity-100" : "size-6 text-white/65 hover:bg-white/10")}>
        <Ellipsis size={17} />
      </button>
      {anchor && createPortal(
        <div className="fixed inset-0 z-[60]" onClick={(e) => {
          e.stopPropagation();
          if (e.target === e.currentTarget) setAnchor(null);
        }} onDoubleClick={(e) => e.stopPropagation()} onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") setAnchor(null);
        }}>
          <div role="dialog" aria-label="Song actions" tabIndex={-1} ref={(el) => { el?.focus(); }}
            className="absolute max-h-[min(400px,85vh)] w-72 overflow-auto rounded-2xl bg-raised p-2.5 text-[13px] text-white shadow-2xl ring-1 ring-white/10 outline-none"
            style={{ left: Math.max(8, Math.min(anchor.left, window.innerWidth - 300)),
              top: Math.max(12, Math.min(anchor.bottom + 4, window.innerHeight - 412)) }}>
            <Actions tracks={tracks} close={() => setAnchor(null)} />
          </div>
        </div>, document.body)}
    </>
  );
}
