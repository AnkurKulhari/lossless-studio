import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ChevronUp, GripVertical, X } from "lucide-react";
import { useRef, useState } from "react";
import type { Track } from "../api/types";
import { basename, formatTime } from "../lib/format";
import { trackArtist, trackTitle } from "../lib/quality";
import { Cover } from "./Cover";

interface Props {
  tracks: (Track | undefined)[];
  paths?: string[];
  onMove: (from: number, to: number) => void;
  onRemove: (i: number) => void;
  onPlay: (i: number) => void;
}

const control = "grid size-7 shrink-0 place-items-center rounded-lg text-white/55 hover:bg-white/10 hover:text-white disabled:opacity-20";

export function OrderedTracks({ tracks, paths, onMove, onRemove, onPlay }: Props) {
  const list = useRef<HTMLDivElement>(null);
  const source = useRef<number | null>(null);
  const [target, setTarget] = useState<number | null>(null);
  const rows = useVirtualizer({
    count: tracks.length,
    getScrollElement: () => list.current,
    estimateSize: () => 56,
    overscan: 5,
  });
  const reset = () => {
    source.current = null;
    setTarget(null);
  };

  return (
    <div ref={list} className="min-h-0 flex-1 overflow-y-auto">
      <ul className="relative" style={{ height: rows.getTotalSize() }}>
        {rows.getVirtualItems().map(({ index: i, start, size }) => {
          const track = tracks[i];
          const title = track ? trackTitle(track) : basename(paths?.[i] ?? "");
          return (
            <li key={i} style={{ top: start, height: size }}
              className={"absolute flex w-full items-center gap-1 rounded-xl px-1 hover:bg-white/[0.07] " + (target === i ? "bg-white/15" : "")}
              onDragOver={(e) => {
                if (source.current === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setTarget(i);
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (source.current !== null) onMove(source.current, i);
                reset();
              }}
            >
              <span draggable title="Drag to reorder" className="cursor-grab p-1 text-white/40 active:cursor-grabbing"
                onDragStart={(e) => {
                  source.current = i;
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", String(i));
                }}
                onDragEnd={reset}>
                <GripVertical size={15} />
              </span>
              <button type="button" disabled={!track} aria-label={"Play " + title} onClick={() => onPlay(i)}
                className="flex min-w-0 flex-1 items-center gap-3 pr-2 text-left disabled:opacity-50">
                <Cover albumId={track?.album_id ?? null} className="size-10" rounded="rounded-lg" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{title}</span>
                  <span className="block truncate text-xs text-white/55">{track ? trackArtist(track) : "Missing from library"}</span>
                </span>
                <span className="text-xs text-white/45 tabular-nums">{formatTime(track?.duration_sec ?? null)}</span>
              </button>
              <button type="button" className={control} disabled={!i} aria-label={"Move " + title + " up"} onClick={() => onMove(i, i - 1)}>
                <ChevronUp size={15} />
              </button>
              <button type="button" className={control} disabled={i === tracks.length - 1} aria-label={"Move " + title + " down"} onClick={() => onMove(i, i + 1)}>
                <ChevronDown size={15} />
              </button>
              <button type="button" className={control} aria-label={"Remove " + title} onClick={() => onRemove(i)}>
                <X size={14} />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
