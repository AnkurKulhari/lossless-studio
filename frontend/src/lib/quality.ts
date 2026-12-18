import type { Track } from "../api/types";
import { basename } from "./format";

export type QualityTier = "transcode" | "hires" | "lossless" | "unknown";

export function isTranscode(t: Pick<Track, "transcode_verdict">): boolean {
  return t.transcode_verdict === "SUSPECTED_TRANSCODE" || t.transcode_verdict === "LOSSY_SOURCE";
}

/** Beyond CD resolution: more than 16 bits or more than 48 kHz. */
export function isHiRes(t: Pick<Track, "bit_depth" | "sample_rate">): boolean {
  return (t.bit_depth ?? 0) > 16 || (t.sample_rate ?? 0) > 48000;
}

/** "Hi-Res Lossless · 24-bit / 96 kHz". Resolution only; the transcode verdict is ignored. */
export function formatQualityLine(bitDepth: number | null, sampleRate: number | null): string | null {
  if (bitDepth == null && sampleRate == null) return null;
  const tier = (bitDepth ?? 0) > 16 || (sampleRate ?? 0) > 48000 ? "Hi-Res Lossless" : "Lossless";
  const parts = [tier];
  const spec: string[] = [];
  if (bitDepth != null) spec.push(`${bitDepth}-bit`);
  if (sampleRate != null) {
    const khz = sampleRate / 1000;
    spec.push(`${Number.isInteger(khz) ? khz : Number(khz.toFixed(1))} kHz`);
  }
  if (spec.length) parts.push(spec.join(" / "));
  return parts.join(" · ");
}

export function qualityTier(t: Track): QualityTier {
  if (t.status !== "ok") return "unknown";
  if (isTranscode(t)) return "transcode";
  return isHiRes(t) ? "hires" : "lossless";
}

export const TIER_LABEL: Record<QualityTier, string> = {
  transcode: "Upsampled / Transcode",
  hires: "Hi-Res Lossless",
  lossless: "Lossless",
  unknown: "Unavailable",
};

export function trackTitle(t: Track): string {
  return t.title?.trim() || basename(t.file_path);
}

export function trackArtist(t: Track): string {
  return t.artist?.trim() || t.album_artist?.trim() || "Unknown Artist";
}

export function isCaf(t: Pick<Track, "file_path">): boolean {
  return t.file_path.toLowerCase().endsWith(".caf");
}
