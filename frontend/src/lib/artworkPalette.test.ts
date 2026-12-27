import { expect, it } from "vitest";
import { artworkPalette, DEFAULT_PALETTE } from "./artworkPalette";

it("keeps black-and-white covers neutral even with a small colored logo", () => {
  const pixels = Array.from({ length: 63 }, (_, i) => {
    const gray = [40, 100, 185][i % 3]!;
    return [gray, gray, gray, 255];
  });
  const palette = artworkPalette(new Uint8ClampedArray([...pixels.flat(), 255, 0, 0, 255]));
  expect(new Set(palette.map(([r]) => r)).size).toBe(3);
  for (const [r, g, b] of palette) expect([r, g, b]).toEqual([r, r, r]);
});

it("preserves a muted warm tint and ignores transparent pixels", () => {
  const [[r, g, b]] = artworkPalette(new Uint8ClampedArray([150, 144, 138, 255, 0, 0, 255, 0]));
  expect(r / g).toBeCloseTo(150 / 144);
  expect(g / b).toBeCloseTo(144 / 138);
  expect(artworkPalette(new Uint8ClampedArray(4))).toBe(DEFAULT_PALETTE);
});

it("lifts small contrasting accents above similar shades of the dominant color", () => {
  const pixels = [
    ...Array(42).fill([32, 40, 110, 255]),
    ...Array(10).fill([32, 40, 130, 255]),
    ...Array(8).fill([32, 40, 95, 255]),
    ...Array(2).fill([170, 50, 10, 255]),
    ...Array(2).fill([10, 100, 40, 255]),
  ];
  const [main, orange, green] = artworkPalette(new Uint8ClampedArray(pixels.flat()));
  expect(main[2]).toBeCloseTo(77);
  expect(orange[0]).toBeGreaterThan(170 * 0.7);
  expect(green[1]).toBeGreaterThan(100 * 0.7);
});
