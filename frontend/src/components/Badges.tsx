import type { MouseEvent } from "react";
import type { Track } from "../api/types";
import { formatSpec } from "../lib/format";
import { qualityTier, TIER_LABEL, type QualityTier } from "../lib/quality";

/** "24-bit/96kHz" as plain tabular text. */
export function SpecPill({ track }: { track: Track }) {
  return <span className="text-[12px] whitespace-nowrap text-white/55 tabular-nums">{formatSpec(track.bit_depth, track.sample_rate)}</span>;
}

/** DR score as text; only heavily limited masters (below DR7) get a color. */
export function DrPill({ score }: { score: number | null }) {
  if (score == null) return <span className="text-[12px] text-white/25">–</span>;
  return (
    <span className={`text-[12px] tabular-nums ${score < 7 ? "text-amber-300" : "text-white/55"}`} title={`Dynamic range score DR${score}`}>
      DR{score}
    </span>
  );
}

const TAG = "inline-flex h-[22px] shrink-0 items-center rounded-md px-2 text-[11.5px] font-medium leading-none whitespace-nowrap";

const TIER_STYLE: Record<QualityTier, string> = {
  hires: "bg-white/[0.1] text-white",
  lossless: "text-white/50 ring-1 ring-inset ring-white/[0.12]",
  transcode: "bg-amber-400/[0.12] text-amber-300",
  unknown: "text-white/35",
};

const SHORT_LABEL: Record<QualityTier, string> = {
  hires: "Hi-Res",
  lossless: "Lossless",
  transcode: "Upsampled",
  unknown: "Unavailable",
};

/** The Lossless / Hi-Res / Upsampled-Transcode tag. A transcode verdict always replaces Hi-Res. */
export function QualityBadge({
  track,
  onClick,
  compact,
  className = "",
}: {
  track: Track;
  onClick?: (e: MouseEvent) => void;
  compact?: boolean;
  className?: string;
}) {
  const tier = qualityTier(track);
  const label = compact ? SHORT_LABEL[tier] : TIER_LABEL[tier];
  const cls = `${TAG} ${TIER_STYLE[tier]} ${className}`;
  if (!onClick) return <span className={cls}>{label}</span>;
  return (
    <button
      type="button"
      onClick={onClick}
      title="Open DSP inspector"
      aria-label={`${TIER_LABEL[tier]}. Open DSP inspector`}
      className={`${cls} transition hover:brightness-125 active:scale-95`}
    >
      {label}
    </button>
  );
}
