import { Music2 } from "lucide-react";
import { useState } from "react";
import { coverUrl } from "../api/client";
import { useCovers } from "../state/covers";

/** Albums whose cover returned 404, so rows stop re-requesting them. */
const missing = new Set<number>();

// Older local servers ignore ?thumbnail=true. Keep only small library images
// across tab switches, even when the server returns the full-resolution cover.
const thumbnails = new Map<string, string>();

function shrinkCover(image: HTMLImageElement, src: string) {
  const scale = 480 / Math.max(image.naturalWidth, image.naturalHeight);
  if (scale >= 1) return;
  const cached = thumbnails.get(src);
  if (cached) {
    image.src = cached;
    return;
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  canvas.toBlob((blob) => {
    if (!blob) return;
    if (!thumbnails.has(src)) {
      if (thumbnails.size >= 64) {
        const oldest = thumbnails.keys().next().value!;
        URL.revokeObjectURL(thumbnails.get(oldest)!);
        thumbnails.delete(oldest);
      }
      thumbnails.set(src, URL.createObjectURL(blob));
    }
    if (image.getAttribute("src") === src) image.src = thumbnails.get(src)!;
  });
}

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
  /** Now Playing loads the full-size cover immediately. */
  original?: boolean;
}

export function Cover({ albumId, className = "", iconSize = 18, rounded = "rounded-md", original = false }: CoverProps) {
  const [, rerender] = useState(0);
  const version = useCovers((s) => (albumId === null ? undefined : s.versions[albumId]));
  const [seenVersion, setSeenVersion] = useState(version);
  if (version !== seenVersion) {
    // A cover was added or removed: forget the cached 404 so the image is requested again.
    if (albumId !== null) missing.delete(albumId);
    setSeenVersion(version);
  }
  const failed = albumId !== null && (version === "none" || missing.has(albumId));
  const base = `relative aspect-square shrink-0 overflow-hidden bg-zinc-800 ring-1 ring-inset ring-white/10 ${rounded} ${className}`;

  if (albumId === null || failed) {
    const g = GRADIENTS[(albumId ?? 0) % GRADIENTS.length];
    return (
      <div className={`${base} grid place-items-center bg-gradient-to-br ${g}`} aria-hidden>
        <Music2 size={iconSize} className="text-white/35" strokeWidth={1.75} />
      </div>
    );
  }
  const src = coverUrl(albumId, version, !original);
  return (
    <div className={base}>
      <img
        key={version ?? ""}
        crossOrigin={original ? undefined : "anonymous"}
        src={thumbnails.get(src) ?? src}
        onLoad={original ? undefined : (e) => shrinkCover(e.currentTarget, src)}
        alt=""
        loading={original ? "eager" : "lazy"}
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
