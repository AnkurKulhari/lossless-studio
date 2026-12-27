import { useVirtualizer } from "@tanstack/react-virtual";
import { Activity, Check, Pause, Play } from "lucide-react";
import { memo, useCallback, useRef, type KeyboardEvent } from "react";
import { useEngine } from "../audio/hooks";
import { formatTime } from "../lib/format";
import { trackArtist, trackTitle } from "../lib/quality";
import { applyClick, type ClickMods } from "../lib/selection";
import type { LibTrack } from "../state/library";
import { usePlayer } from "../state/player";
import { useUi } from "../state/ui";
import { DrPill, QualityBadge, SpecPill } from "./Badges";
import { HeartButton, TrackActions } from "./TrackActions";
import { Cover } from "./Cover";

const ROW_HEIGHT = 58;
// Fixed widths after the album column, so every row's columns line up (each row is its own grid).
const COLS = "grid-cols-[40px_minmax(200px,3fr)_minmax(120px,2fr)_104px_44px_160px_48px_134px]";

const ROW = `absolute top-0 left-0 grid w-full items-center gap-x-3 rounded-xl px-2 ${COLS}`;

function Equalizer({ animate }: { animate: boolean }) {
  return (
    <span className="flex h-3.5 items-end gap-[2px]" aria-hidden>
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="w-[3px] rounded-sm bg-white"
          style={{
            height: animate ? undefined : "40%",
            animation: animate ? `eq 0.9s ease-in-out ${i * 0.15}s infinite alternate` : undefined,
            minHeight: 3,
          }}
        />
      ))}
    </span>
  );
}

interface RowProps {
  track: LibTrack;
  index: number;
  start: number;
  selected: boolean;
  current: boolean;
  playing: boolean;
  onRowClick: (mods: ClickMods, index: number) => void;
  onPlay: (index: number) => void;
}

const TrackRow = memo(function TrackRow({ track, index, start, selected, current, playing, onRowClick, onPlay }: RowProps) {
  const inspect = useUi((s) => s.inspect);
  const inAlbum = useUi((s) => s.albumFilter !== null);
  const setDeck = usePlayer((s) => s.setDeck);
  const togglePlay = usePlayer((s) => s.togglePlay);

  const bg = selected ? "bg-white/[0.11]" : "hover:bg-white/[0.05]";
  const analyzed = track.status === "ok";

  return (
    <div
      role="row"
      aria-selected={selected}
      aria-rowindex={index + 2}
      onClick={(e) => onRowClick({ shift: e.shiftKey, toggle: e.metaKey || e.ctrlKey }, index)}
      onDoubleClick={() => onPlay(index)}
      className={`group ${ROW} select-none ${bg}`}
      style={{ height: ROW_HEIGHT, transform: `translateY(${start}px)` }}
    >
      <div role="gridcell" className="relative flex justify-center">
        <button
          type="button"
          role="checkbox"
          aria-checked={selected}
          aria-label={`Select ${trackTitle(track)}`}
          onClick={(e) => {
            e.stopPropagation();
            onRowClick({ shift: e.shiftKey, toggle: true }, index);
          }}
          className={`grid size-[18px] place-items-center rounded-full border transition ${
            selected
              ? "border-white bg-white text-black"
              : "border-white/25 text-transparent opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          }`}
        >
          <Check size={11} strokeWidth={3.5} />
        </button>
        {!selected && (
          <span className="pointer-events-none absolute text-[12px] text-white/40 tabular-nums group-hover:hidden">
            {current ? <Equalizer animate={playing} /> : inAlbum ? (track.track_number ?? index + 1) : index + 1}
          </span>
        )}
      </div>

      <div role="gridcell" className="flex min-w-0 items-center gap-3">
        <div className="relative shrink-0">
          <Cover albumId={track.album_id} className="size-10" iconSize={14} rounded="rounded-lg" />
          <button
            type="button"
            aria-label={current && playing ? `Pause ${trackTitle(track)}` : `Play ${trackTitle(track)}`}
            onClick={(e) => {
              e.stopPropagation();
              if (current) togglePlay();
              else onPlay(index);
            }}
            className="absolute inset-0 grid place-items-center rounded-lg bg-black/55 text-white opacity-0 transition group-hover:opacity-100 focus-visible:opacity-100"
          >
            {current && playing ? <Pause size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
          </button>
        </div>
        <div className="min-w-0">
          <div className={`truncate text-[13px] leading-[18px] ${current ? "font-semibold text-white" : "text-white/90"}`}>
            {trackTitle(track)}
          </div>
          <div className="truncate text-[12px] leading-4 text-white/50">{trackArtist(track)}</div>
        </div>
      </div>

      <div role="gridcell" className="truncate text-[13px] text-white/55">
        {track.album ?? "–"}
      </div>
      <div role="gridcell" className="truncate">
        {analyzed && <SpecPill track={track} />}
      </div>
      <div role="gridcell" className="truncate">
        {analyzed && <DrPill score={track.dr_score} />}
      </div>
      <div role="gridcell" className="min-w-0">
        <QualityBadge track={track} onClick={analyzed ? (e) => (e.stopPropagation(), inspect(track.id)) : undefined} />
      </div>

      <div role="gridcell" className="text-right text-[12px] text-white/50 tabular-nums">
        {formatTime(track.duration_sec)}
      </div>

      <div
        role="gridcell"
        className="flex items-center justify-end gap-0.5"
      >
        <HeartButton kind="songs" value={track.file_path} label={trackTitle(track)} />
        <div className="flex gap-0.5 opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
          {(["A", "B"] as const).map((d) => (
            <button
              key={d}
              type="button"
              title={`Set as Deck ${d} for A/B comparison`}
              aria-label={`Set ${trackTitle(track)} as Deck ${d}`}
              onClick={(e) => (e.stopPropagation(), setDeck(d, track))}
              className="grid size-6 place-items-center rounded-md text-[11px] font-bold text-white/60 transition hover:bg-white/15 hover:text-white"
            >
              {d}
            </button>
          ))}
          <button
            type="button"
            title="Inspect"
            aria-label={`Inspect ${trackTitle(track)}`}
            disabled={!analyzed}
            onClick={(e) => (e.stopPropagation(), inspect(track.id))}
            className="grid size-6 place-items-center rounded-md text-white/60 transition enabled:hover:bg-white/15 enabled:hover:text-white disabled:opacity-30"
          >
            <Activity size={14} />
          </button>
        </div>
        <TrackActions tracks={[track]} label={trackTitle(track)} />
      </div>
    </div>
  );
});

export const TrackList = memo(function TrackList({ tracks, loading = false }: { tracks: LibTrack[]; loading?: boolean }) {
  const scroller = useRef<HTMLDivElement>(null);
  const anchor = useRef<number | null>(null);
  const selection = useUi((s) => s.selection);
  const setSelection = useUi((s) => s.setSelection);
  const clearSelection = useUi((s) => s.clearSelection);
  const playTracks = usePlayer((s) => s.playTracks);
  const nowPlayingId = usePlayer((s) => s.nowPlaying?.id ?? null);
  const { playing } = useEngine();

  const virtualizer = useVirtualizer({
    count: loading ? 32 : tracks.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: loading ? 0 : 5,
    getItemKey: useCallback((i: number) => tracks[i]?.id ?? i, [tracks]),
  });

  const onRowClick = useCallback(
    (mods: ClickMods, index: number) => {
      const result = applyClick(
        tracks.map((t) => t.id),
        useUi.getState().selection,
        anchor.current,
        index,
        mods,
      );
      anchor.current = result.anchor;
      setSelection(result.selection);
    },
    [tracks, setSelection],
  );

  const onPlay = useCallback((index: number) => playTracks(tracks, index), [tracks, playTracks]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (tracks.length === 0 || e.target !== e.currentTarget) return;
    const cursor = anchor.current ?? -1;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setSelection(tracks.map((t) => t.id));
    } else if (e.key === "Escape") {
      clearSelection();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = Math.min(tracks.length - 1, Math.max(0, cursor + (e.key === "ArrowDown" ? 1 : -1)));
      onRowClick({ shift: e.shiftKey, toggle: false }, next);
      virtualizer.scrollToIndex(next, { align: "auto" });
    } else if (e.key === "Enter" && cursor >= 0) {
      onPlay(cursor);
    }
  };

  return (
    <div role="grid" aria-label="Tracks" aria-busy={loading} aria-rowcount={tracks.length + 1} aria-multiselectable className="flex min-h-0 flex-1 flex-col">
      <div
        role="row"
        className={`grid shrink-0 items-center gap-x-3 mx-4 border-b border-hairline px-2 pb-2 text-[11.5px] font-medium text-white/40 ${COLS}`}
      >
        <span role="columnheader" className="text-center">
          #
        </span>
        <span role="columnheader">Title</span>
        <span role="columnheader">Album</span>
        <span role="columnheader">Format</span>
        <span role="columnheader">DR</span>
        <span role="columnheader">Quality</span>
        <span role="columnheader" className="text-right">
          Time
        </span>
        <span role="columnheader" className="sr-only">
          Actions
        </span>
      </div>

      <div
        ref={scroller}
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="min-h-0 flex-1 overflow-y-auto px-4 pt-1 pb-32 outline-none"
        onClick={(e) => e.target === e.currentTarget && clearSelection()}
      >
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((v) => {
            if (loading) return (
              <div key={v.key} aria-hidden className={ROW} style={{ height: ROW_HEIGHT, transform: `translateY(${v.start}px)` }}>
                <div className="skeleton mx-auto size-3 rounded" />
                <div className="flex items-center gap-3">
                  <div className="skeleton size-10 rounded-lg" />
                  <div className="flex-1 space-y-1.5">
                    <div className="skeleton h-3 w-3/4 rounded" />
                    <div className="skeleton h-2.5 w-1/2 rounded" />
                  </div>
                </div>
                <div className="skeleton h-3 w-2/3 rounded" />
                <div className="skeleton h-5 w-20 rounded-full" />
                <div className="skeleton h-5 w-8 rounded-full" />
                <div className="skeleton h-5 w-24 rounded-full" />
                <div className="skeleton h-3 w-9 justify-self-end rounded" />
              </div>
            );
            const track = tracks[v.index];
            if (!track) return null;
            return (
              <TrackRow
                key={track.id}
                track={track}
                index={v.index}
                start={v.start}
                selected={selection.has(track.id)}
                current={track.id === nowPlayingId}
                playing={playing}
                onRowClick={onRowClick}
                onPlay={onPlay}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
});
