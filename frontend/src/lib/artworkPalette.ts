type RGB = [number, number, number];
export type Palette = [RGB, RGB, RGB];
export const DEFAULT_PALETTE: Palette = [[72, 65, 152], [26, 101, 115], [133, 50, 104]];

/** Group nearby shades by area so a small logo cannot dominate the entire backdrop. */
export function artworkPalette(pixels: Uint8ClampedArray): Palette {
  const groups = new Map<number, { r: number; g: number; b: number; count: number }>();
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3]! < 128) continue;
    const r = pixels[i]!, g = pixels[i + 1]!, b = pixels[i + 2]!;
    const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
    const group = groups.get(key) ?? { r: 0, g: 0, b: 0, count: 0 };
    group.r += r;
    group.g += g;
    group.b += b;
    group.count++;
    groups.set(key, group);
  }
  const ranked = [...groups.values()].sort((a, b) => b.count - a.count);
  if (!ranked.length) return DEFAULT_PALETTE;

  // Keep the most common shade. Choose accents by contrast as well as area
  // so variations of that shade don't crowd out a smaller, distinct color.
  const tones = ranked.map(({ r, g, b, count }) => {
    return { r: r / count, g: g / count, b: b / count, count };
  });
  const primary = tones[0]!;
  const candidates = tones.filter((tone) => tone.count >= Math.min(2, primary.count));
  type Tone = typeof primary;
  const distance = (a: Tone, b: Tone) => (a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2;
  const accent = (other: Tone) => {
    const score = (t: Tone) => Math.min(distance(t, primary), distance(t, other)) * Math.sqrt(t.count);
    return candidates.reduce((best, t) => score(t) > score(best) ? t : best, primary);
  };
  const secondary = accent(primary);
  const third = accent(secondary);
  const shade = ({ r, g, b }: Tone, boost: number): RGB => {
    const light = 0.21 * r + 0.72 * g + 0.07 * b;
    const scale = Math.min(0.7 * boost, 90 / Math.max(1, light), 144 * boost / Math.max(1, r, g, b));
    return [r * scale, g * scale, b * scale];
  };
  return [shade(primary, 1), shade(secondary, 1.15), shade(third, third === primary ? 1 : 1.15)];
}
