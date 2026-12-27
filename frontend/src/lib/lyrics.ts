import type { LyricLine } from "../api/types";

/** Index of the last line whose start time is <= t, or -1 before the first line. Lines are sorted. */
export function activeLineIndex(lines: readonly LyricLine[], t: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lines[mid]!.time_s ?? Infinity) <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

const offsetTag = /^\s*\[offset:\s*([+-]?\d{1,9})\s*\]\s*$/i;
const cue = /^\s*\[\d{1,6}:[0-5]?\d(?:[.,:]\d{1,6})?\]\s*/;
const metadata = /^\s*\[[a-z]+:.*\]\s*$/i;

export function offsetMs(text: string): number {
  let offset = 0;
  for (const line of text.split("\n")) {
    const match = offsetTag.exec(line);
    if (match) offset = Number(match[1]);
  }
  return offset;
}

/** LRC positive offsets display lyrics earlier. Preserve line and word cues verbatim. */
export function shiftLyrics(text: string, laterMs: number): string {
  const offset = offsetMs(text) - laterMs;
  const body = text.split("\n").filter((line) => !offsetTag.test(line)).join("\n");
  return offset ? `[offset:${offset}]\n${body}` : body;
}

export function stampLine(text: string, cursor: number, seconds: number) {
  const lines = text.split("\n");
  let at = text.slice(0, cursor).split("\n").length - 1;
  const skip = (line: string) => !line.trim() || metadata.test(line);
  while (at < lines.length && skip(lines[at]!)) at++;
  if (at === lines.length) return null;
  const ms = Math.max(0, Math.round(seconds * 1000) + offsetMs(text));
  const minutes = String(Math.floor(ms / 60000)).padStart(2, "0");
  const time = ((ms % 60000) / 1000).toFixed(3).padStart(6, "0");
  lines[at] = `[${minutes}:${time}]${lines[at]!.replace(cue, "")}`;
  let next = at + 1;
  while (next < lines.length && skip(lines[next]!)) next++;
  const start = lines.slice(0, next).join("\n").length;
  return { text: lines.join("\n"), cursor: start + Number(next < lines.length) };
}
