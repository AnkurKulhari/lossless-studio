import { ChevronLeft, Download, ListEnd, Pencil, Play, Sparkles, Trash2, Upload, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { Track } from "../api/types";
import { basename } from "../lib/format";
import { exportM3u, parseM3u } from "../lib/m3u";
import { trackArtist, trackTitle } from "../lib/quality";
import { deletePlaylist, moveItem, savePlaylist, smartTracks, useCollections, type Favorite, type Playlist } from "../state/collections";
import { playedTracks, useHistory } from "../state/history";
import { usePreferences } from "../state/preferences";
import { useUi, type Collection } from "../state/ui";
import { useLibrary, type LibTrack } from "../state/library";
import { usePlayer } from "../state/player";
import { toast } from "../state/toasts";
import { groupAlbums } from "../state/visible";
import { Rows } from "./CollectionRows";
import { HealthDashboard } from "./HealthDashboard";
import { Cover } from "./Cover";
import { GlideTabs } from "./GlideTabs";
import { OrderedTracks } from "./OrderedTracks";
import { SmartPlaylistForm } from "./SmartPlaylistForm";
import { HeartButton, PlaylistForm } from "./TrackActions";

const button = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-white/[0.07] px-2.5 text-xs font-medium enabled:hover:bg-white/15 disabled:opacity-35";
const hint = "p-5 text-center text-[13px] text-white/55";

const tabs = {
  mode: "tabs",
  className: "rounded-[14px] bg-surface p-1",
  itemClassName: "h-8 rounded-[10px] px-3 text-[13px] font-medium",
  pillClassName: "rounded-[10px] bg-white shadow-sm",
  activeClassName: "text-black",
  inactiveClassName: "text-white/65 hover:text-white",
  radius: 10,
} as const;

function PlayButtons({ tracks }: { tracks: Track[] }) {
  const { playTracks, enqueue } = usePlayer.getState();
  return (
    <>
      <button type="button" className={button} disabled={!tracks.length} onClick={() => playTracks(tracks, 0)}>
        <Play size={13} fill="currentColor" /> Play
      </button>
      <button type="button" className={button} disabled={!tracks.length} onClick={() => enqueue(tracks)}>
        <ListEnd size={15} /> Add to Queue
      </button>
    </>
  );
}

function artistNames(track: Track) {
  const artist = trackArtist(track);
  const albumArtist = track.album_artist?.trim();
  return albumArtist && albumArtist !== artist ? [artist, albumArtist] : [artist];
}

function Favorites({ catalog }: { catalog: LibTrack[] }) {
  const [kind, setKind] = useState<Favorite>("songs");
  const favorites = useCollections((s) => s.favorites[kind]);
  const groups = useMemo(() => {
    const wanted = new Set(favorites);
    const grouped = new Map<string, Track[]>();
    if (kind === "albums") {
      for (const album of groupAlbums(catalog.filter((t) => wanted.has(String(t.album_id))))) {
        grouped.set(String(album.id), album.tracks);
      }
    } else {
      for (const t of catalog) {
        for (const key of kind === "songs" ? [t.file_path] : artistNames(t)) {
          if (!wanted.has(key)) continue;
          const tracks = grouped.get(key) ?? [];
          tracks.push(t);
          grouped.set(key, tracks);
        }
      }
    }
    return favorites.map((value) => ({ value, tracks: grouped.get(value) ?? [] }));
  }, [catalog, favorites, kind]);
  const all = [...new Set(groups.flatMap((g) => g.tracks))];
  const { playTracks, enqueue } = usePlayer.getState();

  return (
    <>
      <div className="flex flex-wrap items-center gap-1">
        <GlideTabs<Favorite>
          {...tabs}
          ariaLabel="Favorite categories"
          items={[
            { key: "songs", label: "Songs" },
            { key: "albums", label: "Albums" },
            { key: "artists", label: "Artists" },
          ]}
          value={kind}
          onChange={setKind}
        />
        <div className="flex-1" />
        <PlayButtons tracks={all} />
      </div>
      {!groups.length && <p className={hint}>{kind === "artists" ? "Use a song’s ••• menu to favorite its artist." : "Select the heart on " + kind + " to save them here."}</p>}
      <div className="min-h-0 overflow-y-auto">
        {groups.map(({ value, tracks }, i) => {
          const first = tracks[0];
          const title = kind === "artists" ? value : kind === "songs" ? (first ? trackTitle(first) : basename(value)) : (first?.album ?? "Unknown Album");
          return (
            <div key={value} className="flex items-center gap-2 rounded-xl px-2 py-1.5 hover:bg-white/[0.06]">
              <button type="button" disabled={!first} className="flex min-w-0 flex-1 items-center gap-3 text-left" aria-label={(kind === "artists" ? "View artist " : "Play ") + title}
                onClick={() => {
                  if (kind === "artists") useUi.getState().setPanel("Artists", value);
                  else if (kind === "songs") playTracks(all, groups.slice(0, i).filter((g) => g.tracks.length).length);
                  else playTracks(tracks, 0);
                }}>
                <Cover albumId={first?.album_id ?? null} className="size-10" />
                <span className="min-w-0">
                  <span className="block truncate text-[13px] font-medium">{title}</span>
                  <span className="block truncate text-xs text-white/50">
                    {!first ? "Missing from library" : kind === "songs" ? trackArtist(first) :
                      (kind === "albums" ? (first.album_artist ?? trackArtist(first)) + " · " : "") + tracks.length + " tracks"}
                  </span>
                </span>
              </button>
              <button type="button" disabled={!first} className={button} aria-label={"Queue " + title} onClick={() => enqueue(tracks)}><ListEnd size={15} /></button>
              <HeartButton kind={kind} value={value} label={title} />
            </div>
          );
        })}
      </div>
    </>
  );
}

function PlaylistDetail({ playlist, catalog, select, editRules }: {
  playlist: Playlist; catalog: LibTrack[]; select: (name: string) => void; editRules: () => void;
}) {
  const [editing, setEditing] = useState<"rename" | "delete" | null>(null);
  const { paths, name, rules } = playlist;
  const plays = useHistory((s) => rules ? s.plays : null);
  const tracks = useMemo(() => {
    if (rules && plays) return smartTracks(catalog, rules, plays);
    const files = new Map(catalog.map((t) => [t.file_path, t]));
    return paths.map((p) => files.get(p));
  }, [catalog, paths, rules, plays]);
  const available = tracks.filter((t) => t !== undefined);
  const update = (paths: string[]) => savePlaylist({ name, paths }, playlist);
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        <PlayButtons tracks={available} />
        <div className="flex-1" />
        <button type="button" className={button} onClick={() => rules ? editRules() : setEditing("rename")}>
          <Pencil size={13} /> {rules ? "Edit rules" : "Rename"}
        </button>
        <button type="button" className={button} disabled={!tracks.length} onClick={async () => {
          const snapshot = rules ? { name, paths: available.map((t) => t.file_path) } : playlist;
          try { toast.success("Exported " + await exportM3u(snapshot)); }
          catch (err) { toast.error("Export failed. " + String(err)); }
        }}><Download size={14} /> Export M3U8</button>
        <button type="button" className={button} aria-label="Delete playlist" onClick={() => setEditing("delete")}><Trash2 size={14} /></button>
      </div>
      {editing && (
        <div className="flex items-center gap-2 text-[13px]">
          {editing === "rename" ? (
            <PlaylistForm initial={name} onSave={(next) => {
              if (!savePlaylist({ name: next, paths }, playlist)) return false;
              setEditing(null);
              select(next);
              return true;
            }} />
          ) : (
            <>
              <span className="truncate">Delete “{name}”? Music files will stay in your library.</span>
              <button type="button" className={button + " text-red-300"} onClick={() => {
                if (deletePlaylist(playlist)) select("");
              }}>Delete</button>
            </>
          )}
          <button type="button" className={button} onClick={() => setEditing(null)}>Cancel</button>
        </div>
      )}
      {rules ? (
        <>
          <p className="text-xs text-white/55">{songCount(available.length)} · Updates automatically</p>
          {available.length ? <Songs tracks={available} /> : <p className={hint}>No songs match these rules yet.</p>}
        </>
      ) : (
        <>
          {!paths.length && <p className={hint}>Use the ••• menu on a song or album to add music.</p>}
          <OrderedTracks paths={paths} tracks={tracks}
            onPlay={(i) => usePlayer.getState().playTracks(available, tracks.slice(0, i).filter(Boolean).length)}
            onMove={(from, to) => update(moveItem(paths, from, to))}
            onRemove={(i) => update(paths.filter((_, j) => j !== i))} />
        </>
      )}
    </>
  );
}

function Playlists({ catalog }: { catalog: LibTrack[] }) {
  const playlists = useCollections((s) => s.playlists);
  const [selected, select] = useState("");
  const [editor, setEditor] = useState<"new" | Playlist | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const playlist = playlists.find((p) => p.name === selected) ?? playlists[0];
  const create = (name: string, paths: string[] = []) => {
    if (!savePlaylist({ name, paths })) return false;
    select(name);
    return true;
  };
  const importFile = async (file: File) => {
    try {
      const { paths, skipped } = parseM3u(await file.text(), catalog);
      if (!paths.length) return toast.error("No matching songs. Scan the music folder before importing.");
      const base = file.name.replace(/\.m3u8?$/i, "").trim() || "Imported playlist";
      let name = base;
      for (let n = 2; playlists.some((p) => p.name.toLowerCase() === name.toLowerCase()); n++) name = base + " (" + n + ")";
      if (create(name, paths)) toast.success("Imported " + paths.length + " tracks" + (skipped ? " · " + skipped + " skipped" : ""));
    } catch (err) {
      toast.error("Could not import playlist. " + String(err));
    }
  };
  if (editor) return <SmartPlaylistForm catalog={catalog} previous={editor === "new" ? undefined : editor}
    close={(name) => { setEditor(null); if (name) select(name); }} />;
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <PlaylistForm onSave={create} />
        <button type="button" className={button} onClick={() => setEditor("new")} aria-label="New smart playlist">
          <Sparkles size={14} /> Smart playlist
        </button>
        <input ref={input} hidden type="file" accept=".m3u,.m3u8" onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void importFile(file);
        }} />
        <button type="button" className={button} onClick={() => input.current?.click()}><Upload size={14} /> Import M3U</button>
      </div>
      {playlist ? (
        <>
          <select aria-label="Current playlist" value={playlist.name} onChange={(e) => select(e.target.value)}
            className="h-10 shrink-0 rounded-xl bg-white/10 px-3 text-sm font-semibold">
            {playlists.map((p) => <option key={p.name} value={p.name}>{p.name} · {p.rules ? "Smart" : p.paths.length}</option>)}
          </select>
          <PlaylistDetail key={playlist.name} playlist={playlist} catalog={catalog} select={select} editRules={() => setEditor(playlist)} />
        </>
      ) : <p className={hint}>Create a playlist here or use the ••• menu on a song or album.</p>}
    </>
  );
}

const rowButton = "flex min-w-0 flex-1 items-center gap-3 text-left text-[13px] font-medium";
const secondary = "block truncate text-xs font-normal text-white/55";
const songCount = (n: number) => n + (n === 1 ? " song" : " songs");

function Songs({ tracks, showDate = false }: { tracks: Track[]; showDate?: boolean }) {
  const plays = useHistory((s) => s.plays);
  return (
    <Rows count={tracks.length}>{(i) => {
      const track = tracks[i]!;
      const title = trackTitle(track);
      const entry = plays.get(track.file_path);
      return (
        <>
          <button type="button" className={rowButton} aria-label={"Play " + title} onClick={() => usePlayer.getState().playTracks(tracks, i)}>
            <Cover albumId={track.album_id} className="size-10" />
            <span className="min-w-0 flex-1 truncate">{title}<span className={secondary}>{trackArtist(track)}</span></span>
            {entry && <span className="text-right text-xs tabular-nums text-white/70">
              {entry.count} {entry.count === 1 ? "play" : "plays"}
              {showDate && <span className={secondary}>{new Date(entry.lastPlayed).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}</span>}
            </span>}
          </button>
          <HeartButton kind="songs" value={track.file_path} label={title} />
        </>
      );
    }}</Rows>
  );
}

function History({ catalog }: { catalog: LibTrack[] }) {
  const [order, setOrder] = useState<"recent" | "most">("recent");
  const recording = usePreferences((s) => s.recordHistory);
  const plays = useHistory((s) => s.plays);
  const tracks = useMemo(() => playedTracks(catalog, plays, order), [catalog, plays, order]);
  return (
    <>
      <div className="flex flex-wrap items-center gap-1">
        <GlideTabs<"recent" | "most"> {...tabs} ariaLabel="History order" value={order} onChange={setOrder}
          items={[{ key: "recent", label: "Recently Played" }, { key: "most", label: "Most Played" }]} />
        <div className="flex-1" />
        <PlayButtons tracks={tracks} />
      </div>
      {!recording && <p className="text-xs text-white/55">Listening history is paused in Settings.</p>}
      {!tracks.length ? <p className={hint}>No listening history for this library yet.</p> : <Songs key={order} tracks={tracks} showDate />}
    </>
  );
}

type ArtistTab = "albums" | "songs" | "most";

function ArtistPage({ name, tracks }: { name: string; tracks: LibTrack[] }) {
  const albums = useMemo(() => groupAlbums(tracks).sort((a, b) => (b.year ?? 0) - (a.year ?? 0)), [tracks]);
  const [tab, setTab] = useState<ArtistTab>(albums.length ? "albums" : "songs");
  const [albumId, setAlbumId] = useState<number | null>(null);
  const album = albums.find((a) => a.id === albumId);
  const plays = useHistory((s) => s.plays);
  const songs = tab === "most" ? playedTracks(tracks, plays, "most") : album?.tracks ?? tracks;
  return (
    <>
      <div className="flex items-center gap-2">
        <button type="button" className={button} aria-label={album ? "Back to artist" : "All artists"}
          onClick={() => album ? setAlbumId(null) : useUi.getState().setPanel("Artists")}><ChevronLeft size={16} /></button>
        <h3 className="min-w-0 flex-1 truncate font-semibold">{album?.title ?? name}
          <span className={secondary}>{album && name + " · "}{songCount(album?.tracks.length ?? tracks.length)}</span>
        </h3>
        {album ? <HeartButton kind="albums" value={String(album.id)} label={album.title} /> :
          <HeartButton kind="artists" value={name} label={name} />}
        <PlayButtons tracks={songs} />
      </div>
      {!album && <GlideTabs<ArtistTab> {...tabs} ariaLabel="Artist categories" value={tab} onChange={setTab}
        items={[{ key: "albums", label: "Discography" }, { key: "songs", label: "Songs" }, { key: "most", label: "Most Played" }]} />}
      {tab === "albums" && !album ? (
        !albums.length ? <p className={hint}>No albums in this library.</p> :
        <Rows count={albums.length}>{(i) => {
          const record = albums[i]!;
          return (
            <button type="button" className={rowButton} aria-label={"View album " + record.title} onClick={() => setAlbumId(record.id)}>
              <Cover albumId={record.id} className="size-10" />
              <span className="min-w-0 truncate">{record.title}
                <span className={secondary}>{record.year ? record.year + " · " : ""}{songCount(record.tracks.length)}</span>
              </span>
            </button>
          );
        }}</Rows>
      ) : songs.length ? <Songs key={tab} tracks={songs} /> : <p className={hint}>No plays recorded for this artist yet.</p>}
    </>
  );
}

function Artists({ catalog }: { catalog: LibTrack[] }) {
  const name = useUi((s) => s.artist);
  const [query, setQuery] = useState("");
  const artists = useMemo(() => {
    const groups = new Map<string, LibTrack[]>();
    for (const track of catalog) {
      for (const key of artistNames(track)) {
        const tracks = groups.get(key) ?? [];
        tracks.push(track);
        groups.set(key, tracks);
      }
    }
    return [...groups].sort(([a], [b]) => a.localeCompare(b));
  }, [catalog]);
  const current = artists.find(([artist]) => artist === name);
  if (current) return <ArtistPage key={current[0]} name={current[0]} tracks={current[1]} />;
  const filter = query.trim().toLowerCase();
  const results = artists.filter(([artist]) => artist.toLowerCase().includes(filter));
  return (
    <>
      <input type="search" aria-label="Search artists" placeholder="Search artists" value={query} onChange={(e) => setQuery(e.target.value)}
        className="h-9 shrink-0 rounded-xl bg-black/25 px-3 text-sm ring-1 ring-white/10 focus:ring-white/35" />
      {!results.length && <p className={hint}>No artists found.</p>}
      <Rows count={results.length} key={filter}>{(i) => {
        const [artist, tracks] = results[i]!;
        return (
          <>
            <button type="button" className={rowButton} aria-label={"View artist " + artist} onClick={() => useUi.getState().setPanel("Artists", artist)}>
              <Cover albumId={tracks[0]!.album_id} className="size-10" rounded="rounded-full" />
              <span className="min-w-0 truncate">{artist}<span className={secondary}>{songCount(tracks.length)}</span></span>
            </button>
            <HeartButton kind="artists" value={artist} label={artist} />
          </>
        );
      }}</Rows>
    </>
  );
}

export function Collections({ title, close }: { title: Collection; close: () => void }) {
  const catalog = useLibrary((s) => s.catalog);
  const error = useLibrary((s) => s.error);
  return (
    <section role="dialog" aria-label={title}
      className="absolute top-3 bottom-[104px] left-[88px] flex w-[min(560px,calc(100vw-104px))] flex-col gap-4 rounded-[20px] bg-raised p-5 shadow-2xl shadow-black/60 ring-1 ring-white/[0.06] [animation:pop-in_0.16s_ease-out]">
      <header className="flex items-center justify-between">
        <h2 className="text-xl font-semibold">{title}</h2>
        <button type="button" className={button} onClick={close} aria-label={"Close " + title}><X size={15} /></button>
      </header>
      {!catalog ? <p className={hint}>{error ?? "Loading library…"}</p> :
        title === "Library Health" ? <HealthDashboard catalog={catalog} /> :
        title === "Favorites" ? <Favorites catalog={catalog} /> :
        title === "Artists" ? <Artists catalog={catalog} /> :
        title === "History" ? <History catalog={catalog} /> : <Playlists catalog={catalog} />}
    </section>
  );
}
