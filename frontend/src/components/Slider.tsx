import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

interface SliderProps {
  value: number;
  min?: number;
  max?: number;
  /** Values snap to this step when dragging and move by it with the arrow keys. */
  step?: number;
  /** Called continuously while dragging or using the keyboard. */
  onChange?: (value: number) => void;
  /** Called once when a drag ends or a key press lands. */
  onCommit?: (value: number) => void;
  label: string;
  valueText?: string;
  disabled?: boolean;
  fillClassName?: string;
  className?: string;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function Slider({
  value,
  min = 0,
  max = 1,
  step,
  onChange,
  onCommit,
  label,
  valueText,
  disabled,
  fillClassName = "bg-white/85",
  className = "",
}: SliderProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const shown = drag ?? value;
  const span = max - min || 1;
  const pct = clamp(((shown - min) / span) * 100, 0, 100);

  const valueAt = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return shown;
    const raw = min + clamp((clientX - rect.left) / rect.width, 0, 1) * span;
    return step ? clamp(Math.round(raw / step) * step, min, max) : raw;
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const v = valueAt(e.clientX);
    setDrag(v);
    onChange?.(v);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (drag === null) return;
    const v = valueAt(e.clientX);
    setDrag(v);
    onChange?.(v);
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    if (drag === null) return;
    const v = valueAt(e.clientX);
    setDrag(null);
    onCommit?.(v);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const inc = step ?? span / 20;
    let next: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next = shown + inc;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = shown - inc;
    else if (e.key === "Home") next = min;
    else if (e.key === "End") next = max;
    if (next === null) return;
    e.preventDefault();
    const v = clamp(next, min, max);
    onChange?.(v);
    onCommit?.(v);
  };

  return (
    <div
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Number(shown.toFixed(3))}
      aria-valuetext={valueText}
      aria-disabled={disabled}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={() => setDrag(null)}
      onKeyDown={onKeyDown}
      className={`group relative flex h-4 touch-none items-center ${disabled ? "opacity-40" : "cursor-pointer"} ${className}`}
    >
      <div ref={trackRef} className="relative h-1 w-full rounded-full bg-white/15 transition-[height] group-hover:h-1.5 group-focus-visible:h-1.5">
        <div className={`absolute inset-y-0 left-0 rounded-full ${fillClassName}`} style={{ width: `${pct}%` }} />
        <div
          className={`absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow transition-opacity ${
            drag !== null ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
          }`}
          style={{ left: `${pct}%` }}
        />
      </div>
    </div>
  );
}
