export type Deck = "A" | "B";

export const dbToLinear = (db: number): number => 10 ** (db / 20);

export interface MatchResult {
  /** Trim in dB per deck; always <= 0 so matching never adds gain (no clipping risk). */
  db: Record<Deck, number>;
  /** False when either Integrated LUFS is unknown; both trims are then 0 dB. */
  matched: boolean;
}

/**
 * Loudness-match two decks by attenuating the louder one to the quieter one's
 * Integrated LUFS.
 */
export function matchLoudness(lufsA: number | null | undefined, lufsB: number | null | undefined): MatchResult {
  if (lufsA == null || lufsB == null || !Number.isFinite(lufsA) || !Number.isFinite(lufsB)) {
    return { db: { A: 0, B: 0 }, matched: false };
  }
  const target = Math.min(lufsA, lufsB);
  return { db: { A: target - lufsA, B: target - lufsB }, matched: true };
}

/** Volume slider position (0..1) to linear gain, with a squared taper. */
export const volumeToGain = (v: number): number => Math.min(1, Math.max(0, v)) ** 2;
