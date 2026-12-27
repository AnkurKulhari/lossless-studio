import { ChevronDown, ListMusic, MessageSquareQuote } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { api, coverUrl } from "../api/client";
import type { LyricsBody, LyricsLookupOut, LyricsOut, Track } from "../api/types";
import { useActiveLine, useEngine } from "../audio/hooks";
import { artworkPalette, DEFAULT_PALETTE, type Palette } from "../lib/artworkPalette";
import { activeLineIndex } from "../lib/lyrics";
import { basename } from "../lib/format";
import { isHiRes, TIER_LABEL, trackArtist, trackTitle } from "../lib/quality";
import { useCovers } from "../state/covers";
import { usePlayer } from "../state/player";
import { usePreferences } from "../state/preferences";
import { toast } from "../state/toasts";
import { useUi } from "../state/ui";
import { Cover } from "./Cover";
import { GlideTabs } from "./GlideTabs";
import { LyricsEditor } from "./LyricsEditor";
import { OrderedTracks } from "./OrderedTracks";
import { PlaybackControls } from "./Transport";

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
    if (trackId !== null) void loadLyrics(trackId).catch((err) => console.warn("Lyrics prefetch failed", err));
  }, [trackId]);
  const [palette, setPalette] = useState<Palette>(DEFAULT_PALETTE);
  useEffect(() => {
    if (albumId === null || version === "none") {
      setPalette(DEFAULT_PALETTE);
      return;
    }
    // Pre-decode the cover before opening and sample its colors from the same image.
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.decoding = "async";
    image.src = coverUrl(albumId, version);
    let live = true;
    void image.decode().then(() => {
      if (live) setPalette(coverPalette(image));
    }).catch((error) => {
      if (!live) return;
      // Missing artwork is normal. A canvas read failure should not break playback.
      if (image.naturalWidth) console.warn("Could not sample album colors", error);
      setPalette(DEFAULT_PALETTE);
    });
    return () => {
      live = false;
      image.removeAttribute("src");
    };
  }, [albumId, version]);
  if (!open || !track) return null;
  return <NowPlayingView track={track} palette={palette} />;
}

function NowPlayingView({ track, palette }: { track: Track; palette: Palette }) {
  const setOpen = useUi((s) => s.setNowPlayingOpen);
  const rootRef = useRef<HTMLDivElement>(null);
  const closing = useRef(false);
  const caption = useAlbumArtwork(track);
  const animateBackground = usePreferences((s) => s.animatedBackground);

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
    setOpened(false);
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
      if (e.key !== "Escape" || useUi.getState().settingsOpen) return;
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
    const items = [...rootRef.current.querySelectorAll<HTMLElement>("button:enabled, textarea:enabled, [role=slider], [tabindex='0']")];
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

  const [tab, setTab] = useState(() => useUi.getState().nowPlayingTab);
  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label="Now Playing"
      tabIndex={-1}
      onKeyDown={trapTab}
      className="fixed inset-0 z-50 overflow-hidden bg-canvas text-white outline-none [will-change:transform]"
    >
      <Backdrop palette={palette} running={opened && animateBackground} />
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
        <div className="grid min-h-0 flex-1 grid-cols-1 justify-items-center gap-x-[6vw] gap-y-6 overflow-y-auto px-8 pb-8 min-[960px]:grid-cols-[1fr_1.25fr] min-[960px]:content-center min-[960px]:px-[6vw]">
          <ArtworkPane track={track} caption={caption} />
          {/* The artwork and player set the shared row height on desktop. */}
          <div className="relative min-h-[60vh] w-full min-w-0 min-[960px]:min-h-0">
            <div data-np-rise className="absolute inset-0 flex flex-col">
              {tab === "lyrics" ? <LyricsPane key={track.id} track={track} /> : <UpNext />}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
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

// ---------------------------------------------------------------------------
// Animated background
// ---------------------------------------------------------------------------

function coverPalette(image: HTMLImageElement): Palette {
  const sample = document.createElement("canvas");
  sample.width = sample.height = 8;
  const ctx = sample.getContext("2d");
  if (!ctx) return DEFAULT_PALETTE;
  ctx.drawImage(image, 0, 0, 8, 8);
  return artworkPalette(ctx.getImageData(0, 0, 8, 8).data);
}

/** Warp three drifting pools of color in a tiny texture. WebKit scales it to the window. */
function drawBackdrop(frame: ImageData, [a, b, c]: Palette, t: number) {
  const { width, height, data } = frame;
  const ax = 0.23 + 0.25 * Math.sin(t * 0.38);
  const ay = 0.28 + 0.31 * Math.cos(t * 0.47);
  const bx = 0.72 + 0.28 * Math.cos(t * 0.33);
  const by = 0.58 + 0.39 * Math.sin(t * 0.41);
  const cx = 0.46 + 0.37 * Math.cos(t * 0.29 + 1.8);
  const cy = 0.50 + 0.43 * Math.sin(t * 0.35 + 1.6);
  const weight = (dx: number, dy: number) => Math.max(0, 1 - 1.6 * dx * dx - dy * dy) ** 3;
  let i = 0;
  for (let y = 0; y < height; y++) {
    const v = y / height;
    const shift = 0.1 * Math.sin(6 * v + t * 0.48);
    for (let x = 0; x < width; x++) {
      const u = x / width + shift;
      const wa = weight(u - ax, v - ay);
      const wb = weight(u - bx, v - by);
      const wc = weight(u - cx, v - cy);
      const gain = 0.85 / Math.max(1, wa + wb + wc);
      data[i++] = 13 + gain * (a[0] * wa + b[0] * wb + c[0] * wc);
      data[i++] = 13 + gain * (a[1] * wa + b[1] * wb + c[1] * wc);
      data[i++] = 13 + gain * (a[2] * wa + b[2] * wb + c[2] * wc);
      data[i++] = 255;
    }
  }
}

function Backdrop({ palette, running }: { palette: Palette; running: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const colors = useRef(palette);
  const elapsed = useRef(0);
  useLayoutEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d", { alpha: false });
    if (!el || !ctx) return;
    const frame = ctx.createImageData(el.width, el.height);
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    let timer: number | undefined;
    const paint = () => {
      drawBackdrop(frame, colors.current, elapsed.current);
      ctx.putImageData(frame, 0, 0);
    };
    const update = () => {
      window.clearInterval(timer);
      if (document.hidden) return;
      if (!running || motion?.matches) {
        colors.current = palette;
        paint();
        return;
      }
      // No React updates or layout reads per frame. Freeze through open/close transitions.
      const previous = colors.current;
      const start = elapsed.current;
      let last = performance.now();
      timer = window.setInterval(() => {
        const now = performance.now();
        elapsed.current += Math.min(100, now - last) / 1000;
        last = now;
        if (colors.current !== palette) {
          const blend = (elapsed.current - start) / 0.8;
          colors.current = blend >= 1 ? palette : palette.map((target, i) =>
            target.map((channel, j) => previous[i]![j]! * (1 - blend) + channel * blend)
          ) as Palette;
        }
        paint();
      }, 1000 / 20);
    };
    update();
    document.addEventListener("visibilitychange", update);
    motion?.addEventListener("change", update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
      motion?.removeEventListener("change", update);
    };
  }, [palette, running]);

  return <canvas ref={canvas} width={48} height={32} aria-hidden className="pointer-events-none absolute inset-0 size-full" />;
}

// ---------------------------------------------------------------------------
// Left: artwork, details, controls
// ---------------------------------------------------------------------------

function ArtworkPane({ track, caption }: { track: Track; caption: string | null }) {
  const hasQuality = track.bit_depth != null || track.sample_rate != null;
  return (
    <section aria-label="Track" className="w-[clamp(216px,min(30vw,calc(80dvh-270px)),408px)] max-w-full">
      <div data-np-art className="origin-top-left">
        <Cover albumId={track.album_id} className="w-full shadow-xl shadow-black/30" iconSize={48} rounded="rounded-[18px]" original />
      </div>
      <div data-np-rise>
        <p className="h-5 truncate pt-1 text-center text-[11px] text-white/45" aria-live="polite" title={caption ?? undefined}>
          {caption}
        </p>
        <h2 className="truncate text-[17px] leading-6 font-semibold tracking-tight">{trackTitle(track)}</h2>
        <div className="flex items-center justify-between gap-3">
          <p className="truncate text-[13px] leading-5 text-white/65">{trackArtist(track)}</p>
          {hasQuality && (
            <span className="shrink-0 text-[11px] font-medium text-white/70">
              {isHiRes(track) ? TIER_LABEL.hires : TIER_LABEL.lossless}
            </span>
          )}
        </div>
        <div className="mt-4">
          <PlaybackControls />
        </div>
      </div>
    </section>
  );
}

function UpNext() {
  const queue = usePlayer((s) => s.queue);
  const start = usePlayer((s) => s.index + 1);
  const { jumpTo, moveUpcoming, removeUpcoming, clearUpcoming } = usePlayer.getState();
  const { mode } = useEngine();
  const upcoming = queue.slice(start);
  if (mode === "compare") return <p>Exit A/B comparison to edit the queue.</p>;
  return (
    <section aria-label="Up next" className="flex h-full min-w-0 flex-col">
      {upcoming.length === 0 ? (
        <p className="pt-2 text-[15px] text-white/70">Nothing is queued after this track.</p>
      ) : (
        <>
          <div className="flex h-10 shrink-0 items-center justify-between text-xs text-white/55">
            {upcoming.length} up next
            <button type="button" onClick={clearUpcoming} className="hover:text-white">Clear upcoming</button>
          </div>
          <OrderedTracks tracks={upcoming} onPlay={(i) => jumpTo(start + i)}
            onMove={(from, to) => moveUpcoming(start + from, start + to)} onRemove={(i) => removeUpcoming(start + i)} />
        </>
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
  const automatic = usePreferences((s) => s.automaticArtwork);
  useEffect(() => {
    if (!automatic || albumId === null || askedAlbums.has(albumId)) return;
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
  }, [albumId, track.id, setVersion, automatic]);
  return caption && caption.albumId === albumId ? caption.text : null;
}

// ---------------------------------------------------------------------------
// Right: lyrics
// ---------------------------------------------------------------------------

type Preview = Pick<LyricsLookupOut, "lyrics" | "match"> & { edited?: boolean };
type Lookup =
  | { phase: "idle" }
  | { phase: "searching" }
  | { phase: "editing"; text: string }
  | { phase: "preview"; result: Preview; saving: boolean; error: string | null; confirming?: boolean }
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

  const data = embedded && "data" in embedded ? embedded.data : null;
  const backupKey = "lossless-studio.lyrics.previous:" + track.file_path;
  const edit = (text: string) => setLookup({ phase: "editing", text });
  const save = async (result: Preview) => {
    if (!data?.writable || !result.lyrics) return;
    const original = data.lyrics?.text ?? "";
    setLookup({ phase: "preview", result, saving: true, error: null });
    let previous: string | null | undefined;
    try {
      if (original && original !== result.lyrics.text) {
        const backup = localStorage.getItem(backupKey);
        localStorage.setItem(backupKey, original);
        previous = backup;
      }
      const saved = await api.saveLyrics(track.id, result.lyrics.text, original);
      lyricsCache.set(track.id, saved);
      if (alive.current) {
        setEmbedded({ data: saved });
        setLookup({ phase: "idle" });
      }
      toast.success(`Lyrics saved to ${basename(track.file_path)}`);
    } catch (err) {
      if (previous !== undefined) {
        if (previous === null) localStorage.removeItem(backupKey);
        else localStorage.setItem(backupKey, previous);
      }
      if (alive.current) setLookup({ phase: "preview", result, saving: false, error: errorText(err) });
    }
  };

  if (lookup.phase === "editing") {
    let previous = null;
    try {
      previous = localStorage.getItem(backupKey);
    } catch (err) {
      console.warn("Cannot read previous lyrics", err);
    }
    return <LyricsEditor initial={lookup.text} previous={previous} cancel={() => setLookup({ phase: "idle" })}
      preview={(lyrics) => setLookup({ phase: "preview", result: { lyrics, match: null, edited: true }, saving: false, error: null })} />;
  }
  let header: ReactNode = null;
  let body: ReactNode;

  if (lookup.phase === "preview") {
    const { result, saving, error, confirming } = lookup;
    const m = result.match;
    header = (
      <>
        <span className="min-w-0 truncate">
          {result.lyrics?.kind === "synced" ? "Synced" : "Plain"} preview{!result.edited && " · LRCLIB"}{m ? ` · ${m.track_name} — ${m.artist_name}` : ""}
          {m?.album_name && <span className="text-white/40"> · {m.album_name}</span>}
        </span>
        <span className="flex shrink-0 gap-2">
          {data?.writable && (
            <button type="button" className={SECONDARY} disabled={saving} onClick={() => edit(result.lyrics!.text)}>Edit</button>
          )}
          {data?.writable && (
            <button
              type="button"
              className={PRIMARY}
              disabled={saving}
              onClick={() => data?.lyrics && !confirming ? setLookup({ ...lookup, confirming: true }) : save(result)}
            >
              {saving ? "Saving…" : confirming ? "Replace lyrics" : "Save to file"}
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
        {confirming ? (
          <Status text={data?.lyrics?.kind === "synced" && result.lyrics?.kind === "plain"
            ? "Replacing the embedded lyrics with plain text will remove their timing."
            : "Replace the embedded lyrics? You can restore the previous version on this Mac."} />
        ) : <LyricsBodyView lyrics={result.lyrics!} />}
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
            {lookup.phase === "idle" && data?.writable ? (
              <button type="button" className={SECONDARY} onClick={() => edit(data.lyrics?.text ?? "")}>
                {data.lyrics ? "Edit lyrics" : "Add lyrics"}
              </button>
            ) : <span />}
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
    <div className="lyrics-scroll h-full overflow-y-auto pr-4 pb-8 [mask-image:linear-gradient(to_bottom,#000_88%,transparent)]">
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
        className="lyrics-scroll absolute inset-0 overflow-y-auto pr-4 [mask-image:linear-gradient(to_bottom,transparent,#000_6%,#000_86%,transparent)]"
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

