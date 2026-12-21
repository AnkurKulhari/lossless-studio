import { ChevronDown, ListMusic, MessageSquareQuote, Pause, Play, Repeat, Repeat1, RotateCcw, RotateCw, Shuffle, SkipBack, SkipForward, Volume1, Volume2, VolumeX } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { api, coverUrl } from "../api/client";
import type { LyricsBody, LyricsLookupOut, LyricsOut, Track } from "../api/types";
import { engine as audioEngine } from "../audio/engine";
import { useActiveLine, useEngine, usePlayhead } from "../audio/hooks";
import { activeLineIndex } from "../lib/lyrics";
import { basename, formatRemaining, formatTime } from "../lib/format";
import { formatQualityLine, trackArtist, trackTitle } from "../lib/quality";
import { useCovers } from "../state/covers";
import { usePlayer } from "../state/player";
import { toast } from "../state/toasts";
import { useUi } from "../state/ui";
import { Cover } from "./Cover";
import { GlideTabs } from "./GlideTabs";
import { Slider } from "./Slider";
import { IconButton } from "./Transport";

const OPEN_MS = 420;
const CLOSE_MS = 340;
const FADE_MS = 140;
const EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
const FOLLOW_PAUSE_MS = 4000;
const ACTIVE_LINE_AT = 0.22; // the active lyric sits this far down the lyrics column

const reducedMotion = () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Transform that maps element rect `to` onto rect `from` (FLIP), anchored at the top-left corner.
 * `offsetY` is added to the vertical move (to cancel a parent's own slide).
 */
function flipFrom(from: DOMRect, to: DOMRect, offsetY = 0): string {
  const s = from.width / to.width;
  return `translate3d(${from.left - to.left}px, ${from.top - to.top + offsetY}px, 0) scale(${s})`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// View shell
// ---------------------------------------------------------------------------

export function NowPlaying() {
  const open = useUi((s) => s.nowPlayingOpen);
  const track = usePlayer((s) => s.nowPlaying);
  const albumId = track?.album_id ?? null;
  const version = useCovers((s) => (albumId === null ? undefined : s.versions[albumId]));
  const trackId = track?.id ?? null;
  useEffect(() => {
    if (trackId !== null) void loadLyrics(trackId).catch(() => {});
  }, [trackId]);
  useEffect(() => {
    if (albumId === null || version === "none") return;
    const url = coverUrl(albumId, version);
    void prepareBackdrop(url);
    // Decode the full-size cover now: decoding it on first display stalled the opening animation.
    const img = new Image();
    img.src = url;
    img.decode?.().catch(() => {});
    warmCovers.add(img); // keep it referenced so the decoded image stays in memory
    if (warmCovers.size > 3) warmCovers.delete(warmCovers.values().next().value!);
  }, [albumId, version]);
  if (!open || !track) return null;
  return <NowPlayingView track={track} />;
}

function NowPlayingView({ track }: { track: Track }) {
  const setOpen = useUi((s) => s.setNowPlayingOpen);
  const rootRef = useRef<HTMLDivElement>(null);
  const closing = useRef(false);
  const caption = useAlbumArtwork(track);
  const lyricsBox = useLyricsBox(rootRef);

  /**
   * Open slides the view up from the bottom while the artwork grows out of the mini player's
   * cover; close plays it backwards, so the artwork lands on the mini player. Only transforms
   * move: fading the whole view's opacity made WebKit redraw it off-screen on every frame.
   */
  const animate = useCallback((dir: "in" | "out"): Animation | null => {
    const root = rootRef.current;
    if (!root || typeof root.animate !== "function") return null;
    const duration = dir === "in" ? OPEN_MS : CLOSE_MS;
    // Opening holds the start frame through each delay and then lets go; closing holds the end
    // frame until the view unmounts.
    const opts = (extra: KeyframeAnimationOptions = {}): KeyframeAnimationOptions => ({
      duration, easing: EASE, fill: dir === "in" ? "backwards" : "forwards", direction: dir === "in" ? "normal" : "reverse", ...extra,
    });
    // `np-animating` pauses the background drift and drops the artwork's frosted volume strip
    // (index.css), so nothing but the moving layers changes while the view moves.
    root.classList.add("np-animating");
    if (reducedMotion()) return root.animate([{ opacity: 0 }, { opacity: 1 }], opts({ duration: FADE_MS, easing: "linear" }));
    const dy = root.offsetHeight;
    const art = root.querySelector<HTMLElement>("[data-np-art]");
    const mini = document.getElementById("mini-player-cover");
    if (art && mini) {
      // The artwork rides on the sliding view, so its own motion subtracts the slide: with the same
      // duration and easing, the two add up to a straight path between the two covers.
      art.animate([{ transform: flipFrom(mini.getBoundingClientRect(), art.getBoundingClientRect(), -dy) }, { transform: "none" }], opts());
    }
    if (dir === "in") {
      root.querySelectorAll<HTMLElement>("[data-np-rise]").forEach((el) =>
        el.animate([{ opacity: 0, transform: "translate3d(0, 24px, 0)" }, { opacity: 1, transform: "none" }], opts({ delay: 60 })),
      );
    }
    return root.animate([{ transform: `translate3d(0, ${dy}px, 0)` }, { transform: "none" }], opts());
  }, []);

  const [opened, setOpened] = useState(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    root.focus({ preventScroll: true });
    // Mounting the view (layout, images, the lyrics request) makes its first frame slow. Hold it
    // invisible for that frame and start the animation on the next one, so the slow frame is not
    // part of the animation and every frame of the transition is a cheap composite.
    root.style.opacity = "0";
    let f1 = 0;
    let f2 = 0;
    let live = true;
    f1 = requestAnimationFrame(() => {
      f2 = requestAnimationFrame(() => {
        if (!live) return;
        root.style.opacity = "";
        const anim = animate("in");
        const done = () => {
          if (!live) return;
          root.classList.remove("np-animating");
          setOpened(true);
        };
        if (anim) anim.onfinish = done;
        else done();
      });
    });
    return () => {
      live = false;
      cancelAnimationFrame(f1);
      cancelAnimationFrame(f2);
    };
  }, [animate]);

  const close = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    const finish = () => {
      setOpen(false);
      document.querySelector<HTMLElement>("#mini-player-cover")?.focus();
    };
    const anim = animate("out");
    if (anim) anim.onfinish = finish;
    else finish();
  }, [animate, setOpen]);

  // Escape closes this view only (capture phase, so the inspector and A/B panel keep their state).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      e.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [close]);

  // Keep Tab focus inside the dialog.
  const trapTab = (e: ReactKeyboardEvent) => {
    if (e.key !== "Tab" || !rootRef.current) return;
    const items = [...rootRef.current.querySelectorAll<HTMLElement>("button:not([disabled]), [role=slider], [tabindex='0']")];
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const [tab, setTab] = useState<"lyrics" | "queue">("lyrics");
  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label="Now Playing"
      tabIndex={-1}
      onKeyDown={trapTab}
      className="np-root fixed inset-0 z-50 bg-[#0d0d0d] text-white outline-none [will-change:transform]"
    >
      <div className="absolute inset-2.5 overflow-hidden rounded-[28px] bg-canvas ring-1 ring-white/[0.06]">
        <Backdrop albumId={track.album_id} deferred={!opened} />
        <div className="relative flex h-full flex-col">
          <div data-np-rise data-tauri-drag-region className="np-top flex h-16 shrink-0 items-center justify-between px-6">
            <button
              type="button"
              onClick={close}
              aria-label="Close Now Playing"
              title="Close (Esc)"
              className="grid size-9 place-items-center rounded-full bg-black/20 text-white/85 transition hover:bg-black/35 active:scale-95"
            >
              <ChevronDown size={19} />
            </button>
            <GlideTabs
              mode="tabs"
              ariaLabel="Side panel"
              items={[
                { key: "queue", label: <><ListMusic size={14} /> Up Next</> },
                { key: "lyrics", label: <><MessageSquareQuote size={14} /> Lyrics</> },
              ]}
              value={tab}
              onChange={setTab}
              className="rounded-[14px] bg-black/25 p-1"
              itemClassName="h-8 gap-1.5 rounded-[10px] px-3 text-[13px] font-medium"
              pillClassName="rounded-[10px] bg-white"
              activeClassName="text-black"
              inactiveClassName="text-white/70 hover:text-white"
              radius={10}
            />
          </div>
          <div className="grid min-h-0 flex-1 grid-cols-1 justify-items-center gap-x-[6vw] overflow-y-auto px-8 pb-8 min-[960px]:grid-cols-[auto_minmax(0,1fr)] min-[960px]:justify-items-stretch min-[960px]:overflow-hidden min-[960px]:pr-16 min-[960px]:pl-[6vw]">
            <ArtworkPane track={track} caption={caption} />
            <div className="relative min-h-[60vh] w-full min-w-0 min-[960px]:min-h-0">
              <div
                data-np-rise
                className="absolute inset-x-0 flex flex-col"
                style={lyricsBox ? { top: lyricsBox.top, height: lyricsBox.height } : { top: 0, bottom: 0 }}
              >
                {tab === "lyrics" ? <LyricsPane key={track.id} track={track} /> : <UpNext />}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Where the lyrics column goes in the two-column layout: from the top of the artwork to the
 * bottom of the progress bar, so no lyric shows below the timer. `null` in the stacked layout.
 */
function useLyricsBox(rootRef: RefObject<HTMLDivElement | null>): { top: number; height: number } | null {
  const [box, setBox] = useState<{ top: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => {
      const art = root.querySelector<HTMLElement>("[data-np-art]");
      const bar = root.querySelector<HTMLElement>("[data-np-progress]");
      const column = root.querySelector<HTMLElement>("[data-np-art]")?.closest("section")?.nextElementSibling as HTMLElement | null;
      if (!art || !bar || !column || window.innerWidth < 960) return setBox((cur) => (cur === null ? cur : null));
      // offsetTop-based, so the measurement ignores the running open animation's transforms.
      const top = offsetWithin(art, column.offsetParent as HTMLElement) - column.offsetTop;
      const bottom = offsetWithin(bar, column.offsetParent as HTMLElement) + bar.offsetHeight - column.offsetTop;
      const next = { top: Math.max(0, top), height: Math.max(120, bottom - top) };
      // ResizeObserver also fires on mount; skip re-rendering the view when nothing moved.
      setBox((cur) => (cur && cur.top === next.top && cur.height === next.height ? cur : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    const left = root.querySelector("section");
    if (left) ro.observe(left);
    return () => ro.disconnect();
  }, [rootRef]);
  return box;
}

function offsetWithin(el: HTMLElement, ancestor: HTMLElement): number {
  let y = 0;
  let cur: HTMLElement | null = el;
  while (cur && cur !== ancestor) {
    y += cur.offsetTop;
    cur = cur.offsetParent as HTMLElement | null;
  }
  return y;
}

/** Embedded lyrics per track, fetched when a track starts so opening the view never waits for them. */
const lyricsCache = new Map<number, LyricsOut>();
const lyricsPending = new Map<number, Promise<LyricsOut>>();

function loadLyrics(trackId: number, signal?: AbortSignal): Promise<LyricsOut> {
  const cached = lyricsCache.get(trackId);
  if (cached) return Promise.resolve(cached);
  let pending = lyricsPending.get(trackId);
  if (!pending) {
    pending = api
      .lyrics(trackId)
      .then((data) => {
        lyricsCache.set(trackId, data);
        if (lyricsCache.size > 20) lyricsCache.delete(lyricsCache.keys().next().value!);
        return data;
      })
      .finally(() => lyricsPending.delete(trackId));
    lyricsPending.set(trackId, pending);
  }
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    pending.then(resolve, reject);
  });
}

/** The last few covers decoded ahead of opening the view. */
const warmCovers = new Set<HTMLImageElement>();

/** Backdrop images by cover URL, so reopening the view never redraws them mid-transition. */
const backdropCache = new Map<string, string>();
const backdropPending = new Map<string, Promise<string | null>>();

/** Build (once) and cache the backdrop for a cover URL. */
function prepareBackdrop(key: string): Promise<string | null> {
  const cached = backdropCache.get(key);
  if (cached) return Promise.resolve(cached);
  let pending = backdropPending.get(key);
  if (!pending) {
    pending = new Promise<string | null>((resolve) => {
      const img = new Image();
      img.decoding = "async";
      img.crossOrigin = "anonymous"; // reading pixels back from a cross-origin cover needs CORS (desktop app)
      img.onload = () => {
        const url = renderBackdrop(img);
        if (url) backdropCache.set(key, url);
        resolve(url);
      };
      img.onerror = () => resolve(null);
      img.src = key;
    }).finally(() => backdropPending.delete(key));
    backdropPending.set(key, pending);
  }
  return pending;
}

/** The cover reduced to 10 x 10 px, saturated and darkened, as a data URL. */
function renderBackdrop(img: HTMLImageElement): string | null {
  const size = 10;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, size, size);
  // Saturation is baked into these 100 pixels instead of using a CSS filter on screen-sized layers.
  const px = ctx.getImageData(0, 0, size, size);
  const d = px.data;
  for (let i = 0; i < d.length; i += 4) {
    const l = 0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
    for (let k = 0; k < 3; k++) d[i + k] = Math.max(0, Math.min(255, l + (d[i + k]! - l) * 1.35));
  }
  ctx.putImageData(px, 0, 0);
  // Darken so white text keeps > 7:1 over the brightest artwork.
  ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
  ctx.fillRect(0, 0, size, size);
  return c.toDataURL();
}

// --- animated background ------------------------------------------------------

/** Backing size of the background canvas (the long side); the GPU scales it up to the window. */
const BG_RES = 96;
/** The drift is very slow, so 15 redraws a second are plenty. */
const BG_FRAME_MS = 1000 / 15;

/** A soft round "color field": the cover, faded out from 35 % of its radius to the edge. */
function blobSprite(img: CanvasImageSource): HTMLCanvasElement {
  const n = 64;
  const c = document.createElement("canvas");
  c.width = c.height = n;
  const ctx = c.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, n, n);
  const g = ctx.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, n / 2);
  g.addColorStop(0.35, "rgba(0,0,0,1)");
  g.addColorStop(1, "rgba(0,0,0,0)");
  ctx.globalCompositeOperation = "destination-in";
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, n, n);
  return c;
}

/** 0..1..0 over `period` seconds with ease-in-out, like an `alternate` CSS animation. */
const swing = (t: number, period: number) => {
  const p = (t / period) % 2;
  const x = p > 1 ? 2 - p : p;
  return 0.5 - 0.5 * Math.cos(Math.PI * x);
};
const mix = (a: number, b: number, k: number) => a + (b - a) * k;

/**
 * Draw one frame of the background into `ctx` (size `w` x `h` canvas px for a `vw` x `vh` view):
 * the cover flipped across the whole view, three slowly drifting color fields over it, then 30 %
 * black. Geometry is in viewport units, as the CSS version had it.
 */
function drawBackdrop(ctx: CanvasRenderingContext2D, base: HTMLImageElement, blob: HTMLCanvasElement, w: number, h: number, vw: number, vh: number, t: number) {
  const k = w / vw;
  const VW = vw / 100;
  const VH = vh / 100;
  const VMAX = Math.max(vw, vh) / 100;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.imageSmoothingEnabled = true;
  ctx.clearRect(0, 0, w, h);
  // Base: 10 % bleed on every side, mirrored, covering the view.
  const bw = vw * 1.2;
  const bh = vh * 1.2;
  const side = Math.max(bw, bh);
  ctx.save();
  ctx.scale(-k, k);
  ctx.drawImage(base, -(vw / 2) - side / 2, vh / 2 - side / 2, side, side);
  ctx.restore();
  const field = (x: number, y: number, size: number, tx: number, ty: number, rotDeg: number, scale: number, alpha: number) => {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.scale(k, k);
    ctx.translate(x + size / 2 + tx, y + size / 2 + ty);
    ctx.rotate((rotDeg * Math.PI) / 180);
    ctx.scale(scale, scale);
    ctx.drawImage(blob, -size / 2, -size / 2, size, size);
    ctx.restore();
  };
  // Field A: top left, drifting down-right (70 s).
  const a = swing(t, 70);
  field(-20 * VMAX, -25 * VMAX, 90 * VMAX, mix(0, 12 * VW, a), mix(0, 8 * VH, a), mix(0, 40, a), mix(1, 1.15, a), 1);
  // Field B: bottom right, drifting up-left (85 s).
  const b = swing(t, 85);
  const sb = 100 * VMAX;
  field(vw + 25 * VMAX - sb, vh + 30 * VMAX - sb, sb, mix(0, -10 * VW, b), mix(0, -10 * VH, b), mix(180, 130, b), mix(1.1, 0.95, b), 1);
  // Field C: centre, wandering (95 s), 60 % opacity.
  const c = swing(t, 95);
  field(35 * VW, 30 * VH, 60 * VMAX, mix(-8 * VW, 10 * VW, c), mix(6 * VH, -8 * VH, c), mix(0, -60, c), 1, 0.6);
  ctx.globalAlpha = 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "rgba(0,0,0,0.3)";
  ctx.fillRect(0, 0, w, h);
}

/**
 * Apple Music style background, drawn into one tiny canvas that the GPU stretches over the view.
 * The cover reduced to a few pixels leaves only its colors, and scaling it up turns them into
 * smooth gradients. Earlier versions used four screen-sized CSS layers (three masked and
 * animating); compositing those is what stalled the open and close transitions on WebKit. Now
 * the transition has a single small texture to move, and the drift pauses while it runs.
 *
 * While the view is still opening (`deferred`), a backdrop that is not cached yet is not mounted.
 */
function Backdrop({ albumId, deferred }: { albumId: number | null; deferred: boolean }) {
  const version = useCovers((s) => (albumId === null ? undefined : s.versions[albumId]));
  const key = albumId === null || version === "none" ? null : coverUrl(albumId, version);
  const [src, setSrc] = useState<string | null>(() => (key ? (backdropCache.get(key) ?? null) : null));
  const [fresh, setFresh] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!key) return setSrc(null);
    const cached = backdropCache.get(key);
    if (cached) return setSrc(cached);
    setSrc(null);
    let live = true;
    void prepareBackdrop(key).then((url) => {
      if (!live || !url) return;
      setFresh(true);
      setSrc(url);
    });
    return () => {
      live = false;
    };
  }, [key]);

  const mounted = !!src && !(deferred && fresh);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!mounted || !canvas || !src) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let frame = 0;
    let live = true;
    let last = -Infinity;
    const started = performance.now() - 20_000; // start mid-drift rather than at a turning point
    const base = new Image();
    let blob: HTMLCanvasElement | null = null;
    const size = () => {
      const vw = canvas.clientWidth || window.innerWidth;
      const vh = canvas.clientHeight || window.innerHeight;
      const w = vw >= vh ? BG_RES : Math.max(8, Math.round((BG_RES * vw) / vh));
      const h = vw >= vh ? Math.max(8, Math.round((BG_RES * vh) / vw)) : BG_RES;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      return { w, h, vw, vh };
    };
    const paint = (now: number) => {
      if (!blob) return;
      const { w, h, vw, vh } = size();
      drawBackdrop(ctx, base, blob, w, h, vw, vh, (now - started) / 1000);
    };
    const still = reducedMotion();
    const tick = (now: number) => {
      if (!live) return;
      // Hold still while the view opens or closes, and redraw at 15 fps otherwise.
      if (now - last >= BG_FRAME_MS && !canvas.closest(".np-animating")) {
        last = now;
        paint(now);
      }
      if (!still) frame = requestAnimationFrame(tick);
    };
    base.onload = () => {
      if (!live) return;
      blob = blobSprite(base);
      paint(performance.now());
      if (!still) frame = requestAnimationFrame(tick);
    };
    base.src = src;
    const onResize = () => paint(performance.now());
    window.addEventListener("resize", onResize);
    return () => {
      live = false;
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
    };
  }, [mounted, src]);

  if (!mounted) return null;
  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className={`pointer-events-none absolute inset-0 size-full ${fresh ? "[animation:fade-in_0.8s_ease-out]" : ""}`}
    />
  );
}

// ---------------------------------------------------------------------------
// Left: artwork, details, controls
// ---------------------------------------------------------------------------

/**
 * Artwork edge length. It shrinks with the window height so the details and controls below it
 * (about 330 px with the paddings) always fit, and never exceeds 38 % of the width or 540 px.
 */
const ART = "[--art:clamp(150px,min(38vw,calc(100dvh-340px)),540px)]";

function ArtworkPane({ track, caption }: { track: Track; caption: string | null }) {
  const quality = formatQualityLine(track.bit_depth, track.sample_rate);
  const p = usePlayer();
  const comparing = useEngine().mode === "compare";
  return (
    <section aria-label="Track" className={`flex min-w-0 flex-col justify-center py-4 ${ART}`}>
      <div className="w-[var(--art)]">
        <ArtworkWithVolume albumId={track.album_id} />
        <p data-np-rise className="h-5 pt-1 text-center text-[11px] text-white/45" aria-live="polite">
          {caption ?? ""}
        </p>
        <div data-np-rise className="mt-1 flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[20px] leading-7 font-semibold tracking-tight">{trackTitle(track)}</h2>
            <p className="truncate text-[14px] leading-5 text-white/65">{trackArtist(track)}</p>
            {quality && (
              <p className="mt-1 text-[12px] text-white/55 tabular-nums">
                <span className="font-medium text-white/80">{quality.split(" · ")[0]}</span>
                {quality.includes(" · ") && ` · ${quality.split(" · ")[1]}`}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
            <IconButton
              label={p.repeat === "off" ? "Repeat off" : p.repeat === "all" ? "Repeat all" : "Repeat one"}
              active={p.repeat !== "off"}
              onClick={p.cycleRepeat}
              disabled={comparing}
            >
              {p.repeat === "one" ? <Repeat1 size={17} /> : <Repeat size={17} />}
            </IconButton>
            <IconButton label="Shuffle" active={p.shuffle} onClick={p.toggleShuffle} disabled={comparing}>
              <Shuffle size={17} />
            </IconButton>
          </div>
        </div>
        <LargeControls />
      </div>
    </section>
  );
}

/** The artwork, with the reference's frosted volume strip on hover. Scrolling over it changes the volume. */
function ArtworkWithVolume({ albumId }: { albumId: number | null }) {
  const volume = usePlayer((s) => s.volume);
  const setVolume = usePlayer((s) => s.setVolume);
  const Icon = volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  return (
    <div
      data-np-art
      className="group/art relative origin-top-left"
      onWheel={(e) => setVolume(Math.min(1, Math.max(0, volume - Math.sign(e.deltaY) * 0.04)))}
    >
      <Cover albumId={albumId} className="w-full shadow-2xl shadow-black/50" iconSize={64} rounded="rounded-[22px]" eager />
      <div className="absolute inset-x-0 bottom-0 flex h-[30%] items-center gap-3 rounded-b-[22px] np-vol bg-black/25 px-[8%] opacity-0 transition-opacity duration-200 group-hover/art:opacity-100 group-hover/art:backdrop-blur-2xl focus-within:opacity-100 focus-within:backdrop-blur-2xl">
        <button
          type="button"
          aria-label={volume === 0 ? "Unmute" : "Mute"}
          onClick={() => setVolume(volume === 0 ? 0.8 : 0)}
          className="grid size-9 shrink-0 place-items-center rounded-full text-white transition hover:bg-white/10"
        >
          <Icon size={22} />
        </button>
        <Slider
          className="flex-1"
          label="Volume"
          value={volume}
          step={0.01}
          valueText={`${Math.round(volume * 100)}%`}
          onChange={setVolume}
        />
      </div>
    </div>
  );
}

function LargeControls() {
  const engine = useEngine();
  const p = usePlayer();
  const playhead = usePlayhead();
  const [scrub, setScrub] = useState<number | null>(null);
  const comparing = engine.mode === "compare";
  const idle = !p.nowPlaying;
  const elapsed = scrub ?? playhead;
  const skip = (d: number) => p.seek(Math.max(0, audioEngine.getCurrentTime() + d));
  return (
    <div data-np-rise className="mt-3">
      <div className="flex items-center justify-center gap-2">
        <IconButton label="Back 10 seconds" onClick={() => skip(-10)} disabled={idle} className="size-9">
          <RotateCcw size={17} />
        </IconButton>
        <IconButton label="Previous" onClick={p.prev} disabled={idle || comparing} className="size-10">
          <SkipBack size={21} fill="currentColor" />
        </IconButton>
        <button
          type="button"
          aria-label={engine.playing ? "Pause" : "Play"}
          disabled={idle}
          onClick={p.togglePlay}
          className="mx-2 grid size-12 place-items-center rounded-full bg-white text-black transition enabled:hover:scale-105 enabled:active:scale-95 disabled:opacity-35"
        >
          {engine.playing ? <Pause size={21} fill="currentColor" /> : <Play size={21} fill="currentColor" className="ml-0.5" />}
        </button>
        <IconButton label="Next" onClick={p.next} disabled={idle || comparing} className="size-10">
          <SkipForward size={21} fill="currentColor" />
        </IconButton>
        <IconButton label="Forward 10 seconds" onClick={() => skip(10)} disabled={idle} className="size-9">
          <RotateCw size={17} />
        </IconButton>
      </div>
      <div data-np-progress className="mt-3">
        <Slider
          label="Playback position"
          value={idle ? 0 : elapsed}
          max={engine.duration > 0 ? engine.duration : 1}
          valueText={`${formatTime(elapsed)} of ${formatTime(engine.duration)}`}
          disabled={idle || engine.duration <= 0}
          onChange={setScrub}
          onCommit={(v) => {
            setScrub(null);
            p.seek(v);
          }}
        />
        <div className="mt-1 flex justify-between text-[11px] text-white/50 tabular-nums">
          <span>{formatTime(idle ? 0 : elapsed)}</span>
          <span>{idle ? "–:––" : formatRemaining(elapsed, engine.duration)}</span>
        </div>
      </div>
    </div>
  );
}

/** The queue after the current track, in the style of the reference's song rows. */
function UpNext() {
  const queue = usePlayer((s) => s.queue);
  const index = usePlayer((s) => s.index);
  const jumpTo = usePlayer((s) => s.jumpTo);
  const upcoming = queue.slice(index + 1).map((t, i) => ({ t, i: index + 1 + i }));
  return (
    <section aria-label="Up next" className="flex h-full min-w-0 flex-col">
      <div className="flex h-10 shrink-0 items-center text-[12px] text-white/50">
        {upcoming.length ? `${upcoming.length} track${upcoming.length === 1 ? "" : "s"} up next` : ""}
      </div>
      {upcoming.length === 0 ? (
        <p className="pt-2 text-[15px] text-white/70">Nothing is queued after this track.</p>
      ) : (
        <ul className="min-h-0 flex-1 overflow-y-auto pr-2 [mask-image:linear-gradient(to_bottom,#000_88%,transparent)]">
          {upcoming.map(({ t, i }) => (
            <li key={`${t.id}-${i}`}>
              <button
                type="button"
                onClick={() => jumpTo(i)}
                className="group flex w-full max-w-[560px] items-center gap-3 rounded-[14px] px-2.5 py-2 text-left transition hover:bg-white/[0.07]"
              >
                <span className="relative shrink-0">
                  <Cover albumId={t.album_id} className="size-11" iconSize={16} rounded="rounded-[10px]" />
                  <span className="absolute inset-0 grid place-items-center rounded-[10px] bg-black/45 opacity-0 transition group-hover:opacity-100">
                    <Play size={15} fill="currentColor" />
                  </span>
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] font-medium">{trackTitle(t)}</span>
                  <span className="block truncate text-[12.5px] text-white/55">{trackArtist(t)}</span>
                </span>
                <span className="shrink-0 text-[12px] text-white/45 tabular-nums">{formatTime(t.duration_sec)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Artwork lookup (automatic, once per album per page session)
// ---------------------------------------------------------------------------

const askedAlbums = new Set<number>();

function useAlbumArtwork(track: Track): string | null {
  const [caption, setCaption] = useState<{ albumId: number; text: string } | null>(null);
  const setVersion = useCovers((s) => s.setVersion);
  const albumId = track.album_id;
  useEffect(() => {
    if (albumId === null || askedAlbums.has(albumId)) return;
    askedAlbums.add(albumId);
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => setCaption({ albumId, text: "Looking for artwork…" }), 300);
    const clear = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    api
      .fetchArtwork(track.id)
      .then((r) => {
        clear();
        const show = (text: string | null) => setCaption(text ? { albumId, text } : null);
        if (r.status === "applied" || r.status === "stored_only") {
          setVersion(albumId, r.cover_sha256!);
          show(r.status === "stored_only" ? "Artwork kept in the library; this file type can't hold it." : null);
          if (r.status === "applied") {
            const failed = r.failed.length ? ` ${r.failed.length} failed: ${r.failed[0]!.error}` : "";
            toast.success(`Added artwork to ${r.applied} track${r.applied === 1 ? "" : "s"} of “${r.album_title}”.${failed}`, {
              label: "Undo",
              run: () => {
                api
                  .undoArtwork(albumId, r.cover_sha256!)
                  .then((u) => {
                    if (u.cover_cleared) setVersion(albumId, "none");
                    if (u.failed.length) {
                      toast.error(`Removed artwork from ${u.removed} tracks. ${u.failed.length} failed: ${u.failed[0]!.error}`);
                      return;
                    }
                    toast.success(`Removed the artwork from ${u.removed} track${u.removed === 1 ? "" : "s"}.`);
                  })
                  .catch((err) => toast.error(`Couldn't undo the artwork: ${errorText(err)}`));
              },
            });
          }
        } else if (r.status === "not_found") show("No artwork found online");
        else if (r.status === "unavailable") {
          askedAlbums.delete(albumId); // retry next time the view opens
          show("Couldn't reach artwork services");
        } else show(null);
      })
      .catch(() => {
        clear();
        askedAlbums.delete(albumId);
        setCaption({ albumId, text: "Couldn't reach artwork services" });
      });
    return clear;
  }, [albumId, track.id, setVersion]);
  return caption && caption.albumId === albumId ? caption.text : null;
}

// ---------------------------------------------------------------------------
// Right: lyrics
// ---------------------------------------------------------------------------

type Lookup =
  | { phase: "idle" }
  | { phase: "searching" }
  | { phase: "preview"; result: LyricsLookupOut; saving: boolean; error: string | null }
  | { phase: "empty"; text: string }
  | { phase: "failed"; text: string };

const PRIMARY = "h-8 rounded-full bg-white px-4 text-[12.5px] font-semibold text-black transition enabled:hover:bg-white/90 enabled:active:scale-95 disabled:opacity-40";
const SECONDARY = "h-8 rounded-full border border-hairline bg-white/[0.06] px-4 text-[12.5px] font-medium text-white/85 transition hover:bg-white/[0.12] active:scale-95 disabled:opacity-40";

function LyricsPane({ track }: { track: Track }) {
  const [embedded, setEmbedded] = useState<{ data: LyricsOut } | { error: string } | null>(() => {
    const cached = lyricsCache.get(track.id);
    return cached ? { data: cached } : null;
  });
  const [lookup, setLookup] = useState<Lookup>({ phase: "idle" });
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const ctl = new AbortController();
    loadLyrics(track.id, ctl.signal)
      .then((data) => alive.current && setEmbedded((cur) => (cur && "data" in cur && cur.data === data ? cur : { data })))
      .catch((err) => {
        if (alive.current && !(err instanceof DOMException && err.name === "AbortError")) setEmbedded({ error: errorText(err) });
      });
    return () => {
      alive.current = false;
      ctl.abort();
    };
  }, [track.id]);

  const canSearch = !!track.title?.trim() && !!(track.artist?.trim() || track.album_artist?.trim());

  const find = () => {
    setLookup({ phase: "searching" });
    api
      .lookupLyrics(track.id)
      .then((r) => {
        if (!alive.current) return;
        if (r.status === "found" && r.lyrics) setLookup({ phase: "preview", result: r, saving: false, error: null });
        else if (r.status === "instrumental") setLookup({ phase: "empty", text: "LRCLIB lists this track as instrumental." });
        else setLookup({ phase: "empty", text: `No lyrics found for “${r.searched_title}” by ${r.searched_artist}.` });
      })
      .catch((err) => alive.current && setLookup({ phase: "failed", text: errorText(err) }));
  };

  const save = (result: LyricsLookupOut) => {
    setLookup({ phase: "preview", result, saving: true, error: null });
    api
      .saveLyrics(track.id, result.lyrics!.text)
      .then((data) => {
        if (!alive.current) return;
        lyricsCache.set(track.id, data);
        setEmbedded({ data });
        setLookup({ phase: "idle" });
        toast.success(`Lyrics saved to ${basename(track.file_path)}`);
      })
      .catch((err) => alive.current && setLookup({ phase: "preview", result, saving: false, error: errorText(err) }));
  };

  const data = embedded && "data" in embedded ? embedded.data : null;
  let header: ReactNode = null;
  let body: ReactNode;

  if (lookup.phase === "preview") {
    const { result, saving, error } = lookup;
    const m = result.match;
    header = (
      <>
        <span className="min-w-0 truncate">
          From LRCLIB{m ? ` · ${m.track_name} — ${m.artist_name}` : ""}
          {m?.album_name && <span className="text-white/40"> · {m.album_name}</span>}
        </span>
        <span className="flex shrink-0 gap-2">
          {data?.writable !== false && (
            <button type="button" className={PRIMARY} disabled={saving} onClick={() => save(result)}>
              {saving ? "Saving…" : "Save to file"}
            </button>
          )}
          <button type="button" className={SECONDARY} disabled={saving} onClick={() => setLookup({ phase: "idle" })}>
            Discard
          </button>
        </span>
      </>
    );
    body = (
      <>
        {data?.writable === false && <Status text={`Lyrics can't be saved into ${data.container} files.`} small />}
        {error && <Status text={error} small tone="error" />}
        <LyricsBodyView lyrics={result.lyrics!} />
      </>
    );
  } else if (lookup.phase === "searching") {
    body = <Status text="Searching LRCLIB…" />;
  } else if (lookup.phase === "empty" || lookup.phase === "failed") {
    body = (
      <div>
        <Status text={lookup.text} />
        <div className="mt-4 flex gap-2">
          {lookup.phase === "failed" && (
            <button type="button" className={PRIMARY} onClick={find}>
              Try again
            </button>
          )}
          <button type="button" className={SECONDARY} onClick={() => setLookup({ phase: "idle" })}>
            Back
          </button>
        </div>
      </div>
    );
  } else if (embedded === null) {
    body = (
      <div className="space-y-4 pt-2" aria-label="Loading lyrics">
        {[70, 55, 80, 45].map((w) => (
          <div key={w} className="skeleton h-6 rounded-md" style={{ width: `${w}%` }} />
        ))}
      </div>
    );
  } else if ("error" in embedded) {
    body = <Status text={embedded.error} />;
  } else if (embedded.data.lyrics) {
    header = (
      <button type="button" disabled={!canSearch} onClick={find} className="text-white/55 transition hover:text-white disabled:opacity-40">
        Find other lyrics
      </button>
    );
    body = <LyricsBodyView lyrics={embedded.data.lyrics} />;
  } else {
    body = (
      <div className="pt-2">
        <p className="text-[15px] text-white/70">No lyrics in this file.</p>
        <button type="button" className={`${PRIMARY} mt-4`} disabled={!canSearch} onClick={find}>
          Find lyrics
        </button>
        <p className="mt-2 text-[11px] text-white/45">
          {canSearch ? "Searches LRCLIB with the title, artist, album and length." : "Add a title and artist tag to search."}
        </p>
      </div>
    );
  }

  return (
    <section aria-label="Lyrics" className="flex h-full min-w-0 flex-col">
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 text-[12px] text-white/50">
        {lookup.phase === "preview" ? header : (
          <>
            <span />
            {header}
          </>
        )}
      </div>
      <div className="relative min-h-0 flex-1">{body}</div>
    </section>
  );
}

function Status({ text, small, tone }: { text: string; small?: boolean; tone?: "error" }) {
  return (
    <p
      role={tone === "error" ? "alert" : undefined}
      className={`${small ? "mb-3 text-[12px]" : "pt-2 text-[15px]"} ${tone === "error" ? "text-red-300" : "text-white/70"}`}
    >
      {text}
    </p>
  );
}

function LyricsBodyView({ lyrics }: { lyrics: LyricsBody }) {
  if (lyrics.kind === "synced") return <SyncedLines lines={lyrics.lines} />;
  return (
    <div className="h-full overflow-y-auto pr-4 pb-8 [mask-image:linear-gradient(to_bottom,#000_88%,transparent)]">
      <p className="max-w-[30ch] text-[26px] leading-[1.45] font-semibold whitespace-pre-line text-white/80">{lyrics.text}</p>
    </div>
  );
}

/** Lines near the active one stay readable; farther ones recede, so only a few lines draw the eye. */
function lineTone(i: number, active: number): string {
  // Before the first line, treat line 0 as "next up".
  const d = active < 0 ? i + 1 : i - active;
  if (d === 0) return "text-white";
  if (d === -1) return "text-white/30";
  if (d === 1) return "text-white/50";
  if (d === 2) return "text-white/30";
  if (d === 3) return "text-white/16";
  return "text-white/[0.07]";
}

function SyncedLines({ lines }: { lines: LyricsBody["lines"] }) {
  const seek = usePlayer((s) => s.seek);
  const active = useActiveLine(lines, activeLineIndex);
  const boxRef = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [pausedUntil, setPausedUntil] = useState(0);
  const following = pausedUntil === 0;

  // Resume following 4 s after the last manual scroll.
  useEffect(() => {
    if (!pausedUntil) return;
    const id = setTimeout(() => setPausedUntil(0), Math.max(0, pausedUntil - Date.now()));
    return () => clearTimeout(id);
  }, [pausedUntil]);

  useEffect(() => {
    const box = boxRef.current;
    const el = active >= 0 ? lineRefs.current[active] : null;
    if (!box || !following) return;
    const top = el ? el.offsetTop - box.clientHeight * ACTIVE_LINE_AT : 0;
    box.scrollTo({ top: Math.max(0, top), behavior: reducedMotion() ? "auto" : "smooth" });
  }, [active, following]);

  const userScroll = () => setPausedUntil(Date.now() + FOLLOW_PAUSE_MS);

  return (
    <>
      <div
        ref={boxRef}
        onWheel={userScroll}
        onTouchMove={userScroll}
        onKeyDown={(e) => ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(e.key) && userScroll()}
        className="absolute inset-0 overflow-y-auto pr-4 [scrollbar-width:none] [mask-image:linear-gradient(to_bottom,transparent,#000_6%,#000_86%,transparent)]"
      >
        <div className="pt-3 pb-[80vh]">
          {lines.map((ln, i) => {
            const on = i === active;
            return (
              <button
                key={i}
                ref={(el) => {
                  lineRefs.current[i] = el;
                }}
                type="button"
                onClick={() => ln.time_s != null && seek(ln.time_s)}
                aria-current={on ? "true" : undefined}
                className={`relative block max-w-[20ch] rounded-md py-3.5 text-left text-[clamp(26px,2.9vw,42px)] leading-[1.2] font-bold tracking-tight transition-[color,opacity] duration-[200ms] hover:text-white/75 ${lineTone(i, active)}`}
              >
                {on && <span aria-hidden className="absolute top-1/2 -left-3 h-[0.9em] w-0.5 -translate-y-1/2 rounded-full bg-accent" />}
                {ln.text || <span className="text-white/30">· · ·</span>}
              </button>
            );
          })}
        </div>
      </div>
      {!following && (
        <button type="button" onClick={() => setPausedUntil(0)} className={`${SECONDARY} absolute bottom-4 left-0`}>
          Back to current line
        </button>
      )}
    </>
  );
}

