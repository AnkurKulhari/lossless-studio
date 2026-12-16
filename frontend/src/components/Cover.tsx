import { Music2 } from "lucide-react";
import { useState } from "react";
import { coverUrl } from "../api/client";

/** Albums whose cover returned 404, so rows stop re-requesting them. */
const missing = new Set<number>();

const GRADIENTS = [
  "from-rose-900/60 to-zinc-900",
  "from-indigo-900/60 to-zinc-900",
  "from-emerald-900/50 to-zinc-900",
  "from-amber-900/50 to-zinc-900",
  "from-fuchsia-900/50 to-zinc-900",
  "from-sky-900/60 to-zinc-900",
];

interface CoverProps {
  albumId: number | null;
  className?: string;
  /** Icon size for the placeholder, in px. */
  iconSize?: number;
  rounded?: string;
}

export function Cover({ albumId, className = "", iconSize = 18, rounded = "rounded-md" }: CoverProps) {
  const [, rerender] = useState(0);
  const failed = albumId !== null && missing.has(albumId);
  const base = `relative aspect-square shrink-0 overflow-hidden bg-zinc-800 ring-1 ring-inset ring-white/10 ${rounded} ${className}`;

  if (albumId === null || failed) {
    const g = GRADIENTS[(albumId ?? 0) % GRADIENTS.length];
    return (
      <div className={`${base} grid place-items-center bg-gradient-to-br ${g}`} aria-hidden>
        <Music2 size={iconSize} className="text-white/35" strokeWidth={1.75} />
      </div>
    );
  }
  return (
    <div className={base}>
      <img
        src={coverUrl(albumId)}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        className="size-full object-cover"
        onError={() => {
          missing.add(albumId);
          rerender((n) => n + 1);
        }}
      />
    </div>
  );
}
