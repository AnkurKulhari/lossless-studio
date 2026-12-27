import { useVirtualizer } from "@tanstack/react-virtual";
import { Pause, Play } from "lucide-react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { useEngine } from "../audio/hooks";
import { usePlayer } from "../state/player";
import { useUi } from "../state/ui";
import type { Album } from "../state/visible";
import { HeartButton, TrackActions } from "./TrackActions";
import { Cover } from "./Cover";

const MIN_CARD = 172;
const GAP = 22;
const PAD = 24;
const TEXT_HEIGHT = 62;

/** Number of columns that fit `width`, and the resulting card size. */
export function gridMetrics(width: number): { columns: number; card: number } {
  const inner = Math.max(0, width - PAD * 2);
  const columns = Math.max(2, Math.floor((inner + GAP) / (MIN_CARD + GAP)));
  return { columns, card: Math.max(0, (inner - GAP * (columns - 1)) / columns) };
}

/** Quality shown as words under the art; the transcode warning keeps its color. */
const TIER_TEXT = {
  hires: { label: "Hi-Res", cls: "text-white/70" },
  lossless: { label: "Lossless", cls: "text-white/40" },
  transcode: { label: "Upsampled", cls: "text-amber-300/90" },
  unknown: { label: "", cls: "" },
} as const;

const AlbumCard = memo(function AlbumCard({ album, size }: { album: Album; size: number }) {
  const openAlbum = useUi((s) => s.openAlbum);
  const playTracks = usePlayer((s) => s.playTracks);
  const togglePlay = usePlayer((s) => s.togglePlay);
  const isCurrent = usePlayer((s) => s.nowPlaying?.album_id === album.id);
  const { playing } = useEngine();
  const open = () => openAlbum({ id: album.id, title: album.title });

  const tier = TIER_TEXT[album.tier];
  return (
    <div className="group min-w-0" style={{ width: size }}>
      <div className="relative">
        <button
          type="button"
          onClick={open}
          aria-label={`Open ${album.title} by ${album.artist}`}
          className="block w-full overflow-hidden rounded-[18px] transition duration-200 group-hover:brightness-[1.06]"
        >
          <Cover albumId={album.id} className="w-full" iconSize={40} rounded="rounded-[18px]" />
        </button>
        <div className="absolute inset-x-2 top-2 flex justify-between">
          <TrackActions tracks={album.tracks} label={album.title} overlay />
          <HeartButton kind="albums" value={String(album.id)} label={album.title} overlay />
        </div>
        <button
          type="button"
          aria-label={isCurrent && playing ? `Pause ${album.title}` : `Play ${album.title}`}
          onClick={() => (isCurrent ? togglePlay() : playTracks(album.tracks, 0))}
          className={`absolute right-3 bottom-3 grid size-10 place-items-center rounded-full bg-white text-black shadow-lg shadow-black/40 transition hover:scale-105 focus-visible:opacity-100 active:scale-95 ${
            isCurrent ? "opacity-100" : "opacity-0 group-hover:opacity-100"
          }`}
        >
          {isCurrent && playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" className="ml-0.5" />}
        </button>
      </div>
      <button type="button" onClick={open} className="mt-2.5 block w-full px-0.5 text-left">
        <div className="truncate text-[13.5px] leading-[18px] font-semibold text-white">{album.title}</div>
        <div className="truncate text-[12.5px] leading-[18px] text-white/55">{album.artist}</div>
        <div className="truncate text-[12px] leading-[18px] tabular-nums">
          {album.year && <span className="text-white/40">{album.year}</span>}
          {album.year && tier.label && <span className="text-white/25"> · </span>}
          {tier.label && <span className={tier.cls}>{tier.label}</span>}
        </div>
      </button>
    </div>
  );
});

export const AlbumGrid = memo(function AlbumGrid({ albums, loading = false }: { albums: Album[]; loading?: boolean }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => entry && setWidth(entry.contentRect.width));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const { columns, card } = gridMetrics(width);
  const rowCount = loading ? 6 : Math.ceil(albums.length / columns);
  const rowHeight = card + TEXT_HEIGHT + GAP;

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    overscan: loading ? 0 : 1,
  });
  // Row height changes with the window width.
  useLayoutEffect(() => virtualizer.measure(), [rowHeight, virtualizer]);

  return (
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto pb-32" role="list" aria-label="Albums" aria-busy={loading}>
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() + GAP }}>
        {width > 0 &&
          virtualizer.getVirtualItems().map((row) => (
            <div
              key={row.key}
              role="presentation"
              className="absolute top-0 left-0 flex w-full"
              style={{ transform: `translateY(${row.start + GAP}px)`, height: rowHeight, paddingInline: PAD, gap: GAP }}
            >
              {loading ? Array.from({ length: columns }, (_, i) => (
                <div key={i} aria-hidden style={{ width: card }}>
                  <div className="skeleton aspect-square rounded-[18px]" />
                  <div className="skeleton mt-3 h-3 w-3/4 rounded" />
                  <div className="skeleton mt-1.5 h-3 w-1/2 rounded" />
                  <div className="skeleton mt-1.5 h-3 w-1/3 rounded" />
                </div>
              )) : albums.slice(row.index * columns, (row.index + 1) * columns).map((album) => (
                <div key={album.id} role="listitem">
                  <AlbumCard album={album} size={card} />
                </div>
              ))}
            </div>
          ))}
      </div>
    </div>
  );
});
