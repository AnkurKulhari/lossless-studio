/** A damped spring, integrated with semi-implicit Euler. Units are whatever `x` is in (px, degrees). */
export interface Spring {
  x: number;
  v: number;
}

export interface SpringConfig {
  stiffness: number;
  /** Fraction of critical damping: 1 settles without overshoot, below 1 swings. */
  dampingRatio: number;
}

/** Advance `s` towards `target` by `dtSeconds`. Large frame gaps are split so the spring stays stable. */
export function stepSpring(s: Spring, target: number, { stiffness, dampingRatio }: SpringConfig, dtSeconds: number): void {
  const damping = 2 * Math.sqrt(stiffness) * dampingRatio;
  let left = Math.min(dtSeconds, 0.1);
  while (left > 0) {
    const dt = Math.min(left, 1 / 120);
    const a = -stiffness * (s.x - target) - damping * s.v;
    s.v += a * dt;
    s.x += s.v * dt;
    left -= dt;
  }
}

export function settled(s: Spring, target: number, epsilon = 0.25): boolean {
  return Math.abs(s.x - target) < epsilon && Math.abs(s.v) < epsilon * 10;
}

export const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
