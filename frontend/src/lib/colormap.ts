export type PaletteName = "magma" | "inferno";

type Stop = readonly [number, number, number];

// Nine evenly spaced samples of the matplotlib maps (0, 1/8, ... 1).
const STOPS: Record<PaletteName, readonly Stop[]> = {
  magma: [
    [0, 0, 4],
    [28, 16, 68],
    [79, 18, 123],
    [129, 37, 129],
    [181, 54, 122],
    [229, 80, 100],
    [251, 135, 97],
    [254, 194, 135],
    [252, 253, 191],
  ],
  inferno: [
    [0, 0, 4],
    [31, 12, 72],
    [85, 15, 109],
    [136, 34, 106],
    [186, 54, 85],
    [227, 89, 51],
    [249, 140, 10],
    [249, 201, 50],
    [252, 255, 164],
  ],
};

const cache = new Map<PaletteName, Uint8ClampedArray>();

/** 256-entry RGBA lookup table: `lut[v*4 .. v*4+3]` is the colour for byte value `v`. */
export function paletteLut(name: PaletteName): Uint8ClampedArray {
  const hit = cache.get(name);
  if (hit) return hit;
  const stops = STOPS[name];
  const lut = new Uint8ClampedArray(256 * 4);
  const segments = stops.length - 1;
  for (let v = 0; v < 256; v++) {
    const pos = (v / 255) * segments;
    const i = Math.min(segments - 1, Math.floor(pos));
    const f = pos - i;
    const a = stops[i]!;
    const b = stops[i + 1]!;
    lut[v * 4] = a[0] + (b[0] - a[0]) * f;
    lut[v * 4 + 1] = a[1] + (b[1] - a[1]) * f;
    lut[v * 4 + 2] = a[2] + (b[2] - a[2]) * f;
    lut[v * 4 + 3] = 255;
  }
  cache.set(name, lut);
  return lut;
}

export function paletteCssGradient(name: PaletteName): string {
  const colours = STOPS[name].map(([r, g, b]) => `rgb(${r},${g},${b})`);
  return `linear-gradient(to right, ${colours.join(", ")})`;
}
