import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { prefersReducedMotion, settled, stepSpring, type Spring, type SpringConfig } from "../lib/spring";

export interface GlideItem<K extends string> {
  key: K;
  label: ReactNode;
  title?: string;
  ariaLabel?: string;
}

interface GlideTabsProps<K extends string> {
  items: readonly GlideItem<K>[];
  /** Active item; `null` hides the pill (e.g. no tab applies). */
  value: K | null;
  onChange: (key: K) => void;
  /** "nav" sets aria-current, "tabs" role=tab/aria-selected, "toggle" aria-pressed. */
  mode: "nav" | "tabs" | "toggle";
  ariaLabel: string;
  className?: string;
  itemClassName: string;
  /** Background of the moving pill. */
  pillClassName: string;
  /** Text color inside the pill. */
  activeClassName: string;
  /** Text color everywhere else. */
  inactiveClassName: string;
  /** Corner radius of the pill in px (matches `itemClassName`). */
  radius: number;
}

// The edge facing the target moves first and fast; the back edge follows a beat later and softer,
// so the pill stretches across the gap and then settles around the new item.
const LEAD: SpringConfig = { stiffness: 1100, dampingRatio: 0.82 };
const TRAIL: SpringConfig = { stiffness: 420, dampingRatio: 0.92 };
const TRAIL_DELAY_MS = 45;
/** Buttons and their active-color copies share this layout so the two layers line up exactly. */
const CELL = "inline-flex shrink-0 items-center justify-center whitespace-nowrap";

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Segmented control with a gliding pill. The pill is a clip-path window over a layer that holds
 * the pill background and a copy of every label in the active color, so the active text color is
 * revealed exactly as the pill arrives. Only `clip-path` changes per frame (no layout).
 */
export function GlideTabs<K extends string>({
  items,
  value,
  onChange,
  mode,
  ariaLabel,
  className = "",
  itemClassName,
  pillClassName,
  activeClassName,
  inactiveClassName,
  radius,
}: GlideTabsProps<K>) {
  const root = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const [rects, setRects] = useState<Rect[]>([]);
  const edges = useRef({ l: { x: 0, v: 0 } as Spring, r: { x: 0, v: 0 } as Spring, width: 0, top: 0, bottom: 0 });
  const frame = useRef(0);
  const index = value === null ? -1 : items.findIndex((i) => i.key === value);
  const indexRef = useRef(index);

  const paint = useCallback(() => {
    const e = edges.current;
    if (!layer.current) return;
    layer.current.style.clipPath = `inset(${e.top}px ${Math.max(0, e.width - e.r.x)}px ${e.bottom}px ${e.l.x}px round ${radius}px)`;
  }, [radius]);

  const measure = useCallback((): Rect[] => {
    const out = buttons.current.map((b) => (b ? { left: b.offsetLeft, top: b.offsetTop, width: b.offsetWidth, height: b.offsetHeight } : { left: 0, top: 0, width: 0, height: 0 }));
    setRects(out);
    return out;
  }, []);

  const snap = useCallback(
    (all: Rect[], i: number) => {
      const r = all[i];
      const e = edges.current;
      e.width = root.current?.offsetWidth ?? 0;
      if (!r) return;
      e.l = { x: r.left, v: 0 };
      e.r = { x: r.left + r.width, v: 0 };
      e.top = r.top;
      e.bottom = Math.max(0, (root.current?.offsetHeight ?? 0) - r.top - r.height);
      paint();
    },
    [paint],
  );

  // Measure once mounted and whenever the control resizes; resizing snaps (never glides).
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    snap(measure(), Math.max(0, index));
    const ro = new ResizeObserver(() => snap(measure(), Math.max(0, indexRef.current)));
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length]);

  const prevIndex = useRef(index);
  useEffect(() => {
    indexRef.current = index;
    const from = prevIndex.current;
    prevIndex.current = index;
    const all = rects.length === items.length ? rects : measure();
    const target = all[index];
    if (index < 0 || !target) return;
    if (from < 0 || prefersReducedMotion() || from === index) return snap(all, index);

    const e = edges.current;
    const L = target.left;
    const R = target.left + target.width;
    const movingRight = L > e.l.x;
    const started = performance.now();
    let last = started;
    cancelAnimationFrame(frame.current);
    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      const trailing = now - started >= TRAIL_DELAY_MS;
      stepSpring(movingRight ? e.r : e.l, movingRight ? R : L, LEAD, dt);
      if (trailing) stepSpring(movingRight ? e.l : e.r, movingRight ? L : R, TRAIL, dt);
      // The pill never turns inside out.
      if (e.r.x < e.l.x + 8) e.r.x = e.l.x + 8;
      paint();
      if (settled(e.l, L) && settled(e.r, R)) {
        e.l = { x: L, v: 0 };
        e.r = { x: R, v: 0 };
        paint();
        return;
      }
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index]);

  const roleProps = mode === "tabs" ? { role: "tablist" } : mode === "toggle" ? { role: "group" } : {};
  const Wrapper = mode === "nav" ? "nav" : "div";

  return (
    <Wrapper ref={root as never} aria-label={ariaLabel} {...roleProps} className={`relative isolate flex ${className}`}>
      {items.map((item, i) => {
        const on = i === index;
        const state =
          mode === "nav" ? { "aria-current": on ? ("page" as const) : undefined } : mode === "tabs" ? { role: "tab", "aria-selected": on } : { "aria-pressed": on };
        return (
          <button
            key={item.key}
            ref={(el) => {
              buttons.current[i] = el;
            }}
            type="button"
            title={item.title}
            aria-label={item.ariaLabel}
            onClick={() => onChange(item.key)}
            className={`${CELL} relative transition-colors ${itemClassName} ${inactiveClassName}`}
            {...state}
          >
            {item.label}
          </button>
        );
      })}
      <div
        ref={layer}
        aria-hidden
        className={`pointer-events-none absolute inset-0 transition-opacity duration-150 [will-change:clip-path] ${index < 0 ? "opacity-0" : "opacity-100"}`}
      >
        <div className={`absolute inset-0 ${pillClassName}`} />
        {rects.map((r, i) => (
          <span
            key={items[i]?.key ?? i}
            className={`${CELL} absolute ${itemClassName} ${activeClassName}`}
            style={{ left: r.left, top: r.top, width: r.width, height: r.height }}
          >
            {items[i]?.label}
          </span>
        ))}
      </div>
    </Wrapper>
  );
}
