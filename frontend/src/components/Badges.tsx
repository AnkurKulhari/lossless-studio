import { AlertTriangle, AudioLines, Sparkles } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import type { Track } from "../api/types";
import { formatSpec } from "../lib/format";
import { qualityTier, TIER_LABEL, type QualityTier } from "../lib/quality";

const PILL = "inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium leading-none tabular-nums whitespace-nowrap";

export function SpecPill({ track }: { track: Track }) {
  return <span className={`${PILL} bg-white/[0.07] text-white/70`}>{formatSpec(track.bit_depth, track.sample_rate)}</span>;
}

export function DrPill({ score }: { score: number | null }) {
  if (score == null) return null;
  // DR below 7 is typical of heavily limited masters.
  const tone = score < 7 ? "bg-amber-400/15 text-amber-300" : score >= 12 ? "bg-emerald-400/12 text-emerald-300" : "bg-white/[0.07] text-white/70";
  return (
    <span className={`${PILL} ${tone}`} title={`Dynamic range score DR${score}`}>
      DR{score}
    </span>
  );
}

const TIER_STYLE: Record<QualityTier, string> = {
  hires: "bg-gradient-to-r from-amber-300/20 to-rose-400/20 text-amber-200 ring-1 ring-inset ring-amber-300/25",
  lossless: "bg-white/[0.07] text-white/75",
  transcode: "bg-red-500/15 text-red-300 ring-1 ring-inset ring-red-400/25",
  unknown: "bg-white/[0.05] text-white/40",
};

const TIER_ICON: Record<QualityTier, ReactNode> = {
  hires: <Sparkles size={11} strokeWidth={2.25} />,
  lossless: <AudioLines size={11} strokeWidth={2.25} />,
  transcode: <AlertTriangle size={11} strokeWidth={2.25} />,
  unknown: null,
};

/** The Lossless / Hi-Res / Transcode pill. Pass `onClick` to make it open the DSP inspector. */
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
  const label = compact && tier === "hires" ? "Hi-Res" : TIER_LABEL[tier];
  const content = (
    <>
      {TIER_ICON[tier]}
      {label}
    </>
  );
  const cls = `${PILL} ${TIER_STYLE[tier]} ${className}`;
  if (!onClick) return <span className={cls}>{content}</span>;
  return (
    <button
      type="button"
      onClick={onClick}
      title="Open DSP inspector"
      aria-label={`${TIER_LABEL[tier]}. Open DSP inspector`}
      className={`${cls} transition hover:brightness-125 active:scale-95`}
    >
      {content}
    </button>
  );
}
