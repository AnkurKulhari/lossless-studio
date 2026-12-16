import type { SpectrogramPayload } from "../api/types";

export interface Spectrogram {
  rows: number;
  cols: number;
  /** Row-major uint8; row 0 is the lowest frequency. 0 = floorDb, 255 = 0 dBFS. */
  data: Uint8Array;
  freqEdges: Float64Array; // rows + 1, Hz, ascending
  timeEdges: Float64Array; // cols + 1, seconds, ascending
  floorDb: number;
  sampleRate: number;
  nyquist: number;
  duration: number;
}

export function decodeSpectrogram(p: SpectrogramPayload): Spectrogram {
  const [rows, cols] = p.shape;
  const binary = atob(p.data);
  if (binary.length !== rows * cols) {
    throw new Error(`Spectrogram data has ${binary.length} bytes, expected ${rows * cols}`);
  }
  if (p.freq_edges_hz.length !== rows + 1 || p.time_edges_s.length !== cols + 1) {
    throw new Error("Spectrogram axis edges do not match its shape");
  }
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  const freqEdges = Float64Array.from(p.freq_edges_hz);
  const timeEdges = Float64Array.from(p.time_edges_s);
  return {
    rows,
    cols,
    data,
    freqEdges,
    timeEdges,
    floorDb: p.floor_db,
    sampleRate: p.sample_rate,
    nyquist: p.sample_rate / 2,
    duration: timeEdges[cols] ?? 0,
  };
}

/** Index `i` such that `edges[i] <= x < edges[i + 1]`, clamped to `[0, edges.length - 2]`. */
export function findBin(edges: Float64Array, x: number): number {
  let lo = 0;
  let hi = edges.length - 2;
  if (hi <= 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (edges[mid]! <= x) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export const byteToDb = (v: number, floorDb: number): number => floorDb + (v / 255) * -floorDb;

export interface Sample {
  hz: number;
  seconds: number;
  db: number;
}

/** Level under a point given as fractions of the plot (0,0 = top-left; y runs down from Nyquist). */
export function sampleAt(s: Spectrogram, fx: number, fy: number): Sample {
  const x = Math.min(1, Math.max(0, fx));
  const y = Math.min(1, Math.max(0, fy));
  const hz = (1 - y) * s.nyquist;
  const seconds = x * s.duration;
  const row = findBin(s.freqEdges, hz);
  const col = findBin(s.timeEdges, seconds);
  return { hz, seconds, db: byteToDb(s.data[row * s.cols + col]!, s.floorDb) };
}

/**
 * Paint the spectrogram into an RGBA buffer of `width x height` pixels.
 * Frequency runs 0 Hz (bottom) to Nyquist (top) on a linear axis; each output
 * pixel is looked up through the true bin edges, so the uneven row grouping the
 * backend uses does not distort the picture.
 */
export function renderPixels(s: Spectrogram, width: number, height: number, lut: Uint8ClampedArray): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(width * height * 4);
  const colForX = new Int32Array(width);
  for (let x = 0; x < width; x++) {
    colForX[x] = findBin(s.timeEdges, ((x + 0.5) / width) * s.duration);
  }
  for (let y = 0; y < height; y++) {
    const hz = (1 - (y + 0.5) / height) * s.nyquist;
    const rowBase = findBin(s.freqEdges, hz) * s.cols;
    let o = y * width * 4;
    for (let x = 0; x < width; x++) {
      const v = s.data[rowBase + colForX[x]!]! * 4;
      out[o++] = lut[v]!;
      out[o++] = lut[v + 1]!;
      out[o++] = lut[v + 2]!;
      out[o++] = 255;
    }
  }
  return out;
}

/** Round axis ticks (inclusive of 0) with at most `maxTicks` entries. */
export function niceTicks(max: number, maxTicks: number, steps: readonly number[]): number[] {
  if (!(max > 0)) return [0];
  let step = steps[steps.length - 1]!;
  for (const candidate of steps) {
    if (Math.floor(max / candidate) + 1 <= maxTicks) {
      step = candidate;
      break;
    }
  }
  const ticks: number[] = [];
  for (let v = 0; v <= max + 1e-9; v += step) ticks.push(v);
  return ticks;
}

const FREQ_STEPS = [500, 1000, 2000, 2500, 5000, 10000, 20000, 25000, 50000] as const;
const TIME_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600] as const;

export const freqTicks = (nyquist: number, maxTicks: number): number[] => niceTicks(nyquist, maxTicks, FREQ_STEPS);
export const timeTicks = (duration: number, maxTicks: number): number[] => niceTicks(duration, maxTicks, TIME_STEPS);
