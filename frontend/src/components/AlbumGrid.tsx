import { useVirtualizer } from "@tanstack/react-virtual";
import { Pause, Play } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { useEngine } from "../audio/hooks";
import { TIER_LABEL } from "../lib/quality";
import { usePlayer } from "../state/player";
import { useUi } from "../state/ui";
import type { Album } from "../state/visible";
import { Cover } from "./Cover";

const MIN_CARD = 168;
const GAP = 20;
const PAD = 24;
const TEXT_HEIGHT = 54;

/** Number of columns that fit `width`, and the resulting card size. */
export function gridMetrics(width: number): { columns: number; card: number } {
  const inner = Math.max(0, width - PAD * 2);
  const columns = Math.max(2, Math.floor((inner + GAP) / (MIN_CARD + GAP)));
  return { columns, card: Math.max(0, (inner - GAP * (columns - 1)) / columns) };
}

const TIER_BADGE = {
  hires: "bg-black/55 text-amber-200",
  lossless: "bg-black/55 text-white/80",
  transcode: "bg-red-600/80 text-white",
  unknown: "hidden",
} as const;

const AlbumCard = memo(function AlbumCard({ album, size }: { album: Album; size: number }) {
  const openAlbum = useUi((s) => s.openAlbum);
  const playTracks = usePlayer((s) => s.playTracks);
  const togglePlay = usePlayer((s) => s.togglePlay);
  const isCurrent = usePlayer((s) => s.nowPlaying?.album_id === album.id);
  const { playing } = useEngine();
  const open = () => openAlbum({ id: album.id, title: album.title });

  return (
    <div className="group min-w-0" style={{ width: size }}>
      <div className="relative">
        <button
          type="button"
          onClick={open}
          aria-label={`Open ${album.title} by ${album.artist}`}
          className="block w-full overflow-hidden rounded-lg shadow-lg shadow-black/40 transition group-hover:shadow-xl"
        >
          <Cover albumId={album.id} className="w-full" iconSize={40} rounded="rounded-lg" />
        </button>
        <span
          className={`pointer-events-none absolute right-2 bottom-2 rounded-full px-2 py-0.5 text-[10px] font-semibold backdrop-blur-md ${TIER_BADGE[album.tier]}`}
        >
          {TIER_LABEL[album.tier]}
        </span>
        <button
          type="button"
          aria-label={isCurrent && playing ? `Pause ${album.title}` : `Play ${album.title}`}
          onClick={() => (isCurrent ? togglePlay() : playTracks(album.tracks, 0))}
          className="absolute bottom-2 left-2 grid size-9 place-items-center rounded-full bg-white/90 text-black opacity-0 shadow-lg backdrop-blur transition group-hover:opacity-100 hover:scale-105 focus-visible:opacity-100 active:scale-95"
        >
          {isCurrent && playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" className="ml-0.5" />}
        </button>
      </div>
      <button type="button" onClick={open} className="mt-2 block w-full text-left">
        <div className="truncate text-[13px] leading-[18px] font-medium text-white">{album.title}</div>
        <div className="truncate text-[12px] leading-4 text-white/50">{album.artist}</div>
        {album.year && <div className="text-[12px] leading-4 text-white/35 tabular-nums">{album.year}</div>}
      </button>
    </div>
  );
});

export function AlbumGrid({ albums }: { albums: Album[] }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => entry && setWidth(entry.contentRect.width));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const { columns, card } = gridMetrics(width);
  const rowCount = Math.ceil(albums.length / columns);
  const rowHeight = card + TEXT_HEIGHT + GAP;

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    overscan: 3,
  });
  // Row height changes with the window width.
  useEffect(() => virtualizer.measure(), [rowHeight, virtualizer]);

  return (
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto pb-28" role="list" aria-label="Albums">
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() + GAP }}>
        {width > 0 &&
          virtualizer.getVirtualItems().map((row) => (
            <div
              key={row.key}
              role="presentation"
              className="absolute top-0 left-0 flex w-full"
              style={{ transform: `translateY(${row.start + GAP}px)`, height: rowHeight, paddingInline: PAD, gap: GAP }}
            >
              {albums.slice(row.index * columns, (row.index + 1) * columns).map((album) => (
                <div key={album.id} role="listitem">
                  <AlbumCard album={album} size={card} />
                </div>
              ))}
            </div>
          ))}
      </div>
    </div>
  );
}
