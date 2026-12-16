const MINUS = "\u2212"; // typographic minus; same width as "+" in tabular figures

export function formatTime(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "–:––";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** "-3:21" style remaining time. */
export function formatRemaining(elapsed: number, duration: number): string {
  if (!Number.isFinite(duration) || duration <= 0) return "–:––";
  return `${MINUS}${formatTime(Math.max(0, duration - elapsed))}`;
}

export function formatSampleRate(hz: number | null | undefined): string {
  if (hz == null) return "–";
  const khz = hz / 1000;
  return `${Number.isInteger(khz) ? khz : Number(khz.toFixed(1))}kHz`;
}

/** "24-bit/96kHz" */
export function formatSpec(bitDepth: number | null | undefined, sampleRate: number | null | undefined): string {
  if (bitDepth == null && sampleRate == null) return "–";
  const bits = bitDepth == null ? "–" : `${bitDepth}-bit`;
  return `${bits}/${formatSampleRate(sampleRate)}`;
}

export function formatHz(hz: number | null | undefined): string {
  if (hz == null || !Number.isFinite(hz)) return "–";
  if (hz >= 1000) return `${(hz / 1000).toFixed(hz >= 10000 ? 1 : 2)} kHz`;
  return `${Math.round(hz)} Hz`;
}

/** Compact frequency-axis label: "0", "500", "5k", "22.05k". */
export function formatAxisHz(hz: number): string {
  if (hz < 1000) return String(Math.round(hz));
  const k = hz / 1000;
  return `${Number(k.toFixed(2))}k`;
}

export function formatDb(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return "–";
  const text = Math.abs(value).toFixed(digits);
  return value < 0 && Number(text) !== 0 ? `${MINUS}${text}` : text;
}

export function formatSignedDb(value: number, digits = 1): string {
  const text = Math.abs(value).toFixed(digits);
  if (Number(text) === 0) return `0.${"0".repeat(digits)}`;
  return `${value < 0 ? MINUS : "+"}${text}`;
}

export function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function basename(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}
