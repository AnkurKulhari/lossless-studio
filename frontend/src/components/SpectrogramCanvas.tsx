import { useCallback, useEffect, useRef, type PointerEvent } from "react";
import { paletteLut, type PaletteName } from "../lib/colormap";
import { formatAxisHz, formatDb, formatHz, formatTime } from "../lib/format";
import { freqTicks, renderPixels, sampleAt, timeTicks, type Spectrogram } from "../lib/spectrogram";

const MARGIN = { left: 46, right: 10, top: 10, bottom: 24 };
const FONT = '11px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif';
const MONO = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
const ACCENT = "#fa243c";

interface Props {
  spec: Spectrogram;
  /** Transcode cutoff to mark with a line; `null` when none was found. */
  cutoffHz: number | null;
  palette: PaletteName;
  height?: number;
}

interface Bitmap {
  spec: Spectrogram;
  palette: PaletteName;
  width: number;
  height: number;
  canvas: HTMLCanvasElement;
}

export function SpectrogramCanvas({ spec, cutoffHz, palette, height = 300 }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const size = useRef({ width: 0, dpr: 1 });
  const bitmap = useRef<Bitmap | null>(null);
  const hover = useRef<{ x: number; y: number } | null>(null);
  const frame = useRef(0);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    const { width, dpr } = size.current;
    if (!canvas || !ctx || width === 0) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const px = MARGIN.left;
    const py = MARGIN.top;
    const pw = width - MARGIN.left - MARGIN.right;
    const ph = height - MARGIN.top - MARGIN.bottom;
    if (pw <= 0 || ph <= 0) return;

    // The heatmap is rendered once per size/palette at device resolution.
    const bw = Math.round(pw * dpr);
    const bh = Math.round(ph * dpr);
    let bmp = bitmap.current;
    if (!bmp || bmp.spec !== spec || bmp.palette !== palette || bmp.width !== bw || bmp.height !== bh) {
      const off = document.createElement("canvas");
      off.width = bw;
      off.height = bh;
      off.getContext("2d")?.putImageData(new ImageData(renderPixels(spec, bw, bh, paletteLut(palette)), bw, bh), 0, 0);
      bmp = bitmap.current = { spec, palette, width: bw, height: bh, canvas: off };
    }
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(bmp.canvas, px, py, pw, ph);

    const yOf = (hz: number) => py + ph * (1 - hz / spec.nyquist);
    const xOf = (s: number) => px + pw * (s / spec.duration);

    // Frequency axis: 0 Hz at the bottom up to Nyquist at the top.
    ctx.font = FONT;
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 1;
    const maxFreqTicks = Math.max(3, Math.floor(ph / 34));
    const ticks = freqTicks(spec.nyquist, maxFreqTicks);
    for (const hz of ticks) {
      const y = Math.round(yOf(hz)) + 0.5;
      ctx.strokeStyle = "rgba(255,255,255,0.10)";
      ctx.beginPath();
      ctx.moveTo(px, y);
      ctx.lineTo(px + pw, y);
      ctx.stroke();
      ctx.fillStyle = "rgba(255,255,255,0.6)";
      ctx.fillText(hz === 0 ? "0 Hz" : formatAxisHz(hz), px - 6, Math.min(y, py + ph - 5));
    }
    const lastTick = ticks[ticks.length - 1] ?? 0;
    if (yOf(lastTick) - py > 12) {
      ctx.fillStyle = "rgba(255,255,255,0.85)";
      ctx.fillText(formatAxisHz(spec.nyquist), px - 6, py + 5);
    }

    // Time axis.
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const tTicks = timeTicks(spec.duration, Math.max(2, Math.floor(pw / 56)));
    for (const s of tTicks) {
      const x = Math.round(xOf(s)) + 0.5;
      ctx.strokeStyle = "rgba(255,255,255,0.07)";
      ctx.beginPath();
      ctx.moveTo(x, py);
      ctx.lineTo(x, py + ph);
      ctx.stroke();
      ctx.fillStyle = "rgba(255,255,255,0.55)";
      ctx.fillText(formatTime(s), x, py + ph + 6);
    }

    // Transcode cutoff.
    if (cutoffHz != null && cutoffHz > 0 && cutoffHz < spec.nyquist) {
      const y = Math.round(yOf(cutoffHz)) + 0.5;
      ctx.save();
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      ctx.shadowColor = "rgba(0,0,0,0.8)";
      ctx.shadowBlur = 3;
      ctx.beginPath();
      ctx.moveTo(px, y);
      ctx.lineTo(px + pw, y);
      ctx.stroke();
      ctx.restore();

      const label = `Cutoff ${formatHz(cutoffHz)}`;
      ctx.font = FONT;
      const tw = ctx.measureText(label).width + 12;
      const ly = y - 9 - 18 > py ? y - 22 : y + 5;
      ctx.fillStyle = "rgba(0,0,0,0.72)";
      ctx.beginPath();
      ctx.roundRect(px + pw - tw - 6, ly, tw, 17, 5);
      ctx.fill();
      ctx.fillStyle = "#ff8a97";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(label, px + pw - tw, ly + 9);
    }

    // Hover crosshair and readout.
    const h = hover.current;
    if (h && h.x >= px && h.x <= px + pw && h.y >= py && h.y <= py + ph) {
      ctx.strokeStyle = "rgba(255,255,255,0.7)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.round(h.x) + 0.5, py);
      ctx.lineTo(Math.round(h.x) + 0.5, py + ph);
      ctx.moveTo(px, Math.round(h.y) + 0.5);
      ctx.lineTo(px + pw, Math.round(h.y) + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);

      const s = sampleAt(spec, (h.x - px) / pw, (h.y - py) / ph);
      const text = `${formatHz(s.hz)}  ${formatTime(s.seconds)}  ${formatDb(s.db)} dBFS`;
      ctx.font = MONO;
      const tw = ctx.measureText(text).width + 14;
      let bx = h.x + 12;
      if (bx + tw > px + pw) bx = h.x - 12 - tw;
      const by = Math.min(Math.max(h.y - 30, py + 2), py + ph - 22);
      ctx.fillStyle = "rgba(20,20,22,0.88)";
      ctx.strokeStyle = "rgba(255,255,255,0.18)";
      ctx.beginPath();
      ctx.roundRect(bx, by, tw, 20, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#fff";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(text, bx + 7, by + 10.5);
    }
  }, [spec, cutoffHz, palette, height]);

  const schedule = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(draw);
  }, [draw]);

  // Size the backing store to the element and the display's pixel ratio.
  useEffect(() => {
    const el = wrap.current;
    const canvas = canvasRef.current;
    if (!el || !canvas) return;
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const width = Math.floor(el.clientWidth);
      size.current = { width, dpr };
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.height = `${height}px`;
      schedule();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(el);
    resize();
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame.current);
    };
  }, [height, schedule]);

  useEffect(schedule, [schedule]);

  const onMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    hover.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    schedule();
  };
  const onLeave = () => {
    hover.current = null;
    schedule();
  };

  return (
    <div ref={wrap} className="w-full">
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={`Spectrogram from 0 Hz to ${formatHz(spec.nyquist)} over ${formatTime(spec.duration)}${
          cutoffHz ? `, with a frequency cutoff at ${formatHz(cutoffHz)}` : ""
        }`}
        onPointerMove={onMove}
        onPointerLeave={onLeave}
        className="block w-full cursor-crosshair rounded-lg bg-[#0b0b0c] ring-1 ring-white/10"
      />
    </div>
  );
}
