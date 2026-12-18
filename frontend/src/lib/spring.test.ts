import { describe, expect, it } from "vitest";
import { settled, stepSpring } from "./spring";

describe("stepSpring", () => {
  it("reaches the target and stops", () => {
    const s = { x: 0, v: 0 };
    for (let i = 0; i < 120; i++) stepSpring(s, 100, { stiffness: 420, dampingRatio: 0.92 }, 1 / 60);
    expect(settled(s, 100)).toBe(true);
  });
  it("an under-damped spring overshoots, then swings back to rest", () => {
    const s = { x: 16, v: 0 };
    let min = Infinity;
    for (let i = 0; i < 240; i++) {
      stepSpring(s, 0, { stiffness: 320, dampingRatio: 0.45 }, 1 / 60);
      min = Math.min(min, s.x);
    }
    expect(min).toBeLessThan(0);
    expect(settled(s, 0, 0.05)).toBe(true);
  });
  it("stays stable across a long frame gap", () => {
    const s = { x: 0, v: 0 };
    stepSpring(s, 50, { stiffness: 1100, dampingRatio: 0.82 }, 2);
    expect(Number.isFinite(s.x) && Math.abs(s.x) < 200).toBe(true);
  });
});
