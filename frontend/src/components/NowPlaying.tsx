import { ChevronDown, ListMusic, MessageSquareQuote, Pause, Play, Repeat, Repeat1, RotateCcw, RotateCw, Shuffle, SkipBack, SkipForward, Volume1, Volume2, VolumeX } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { api, coverUrl } from "../api/client";
import type { LyricsBody, LyricsLookupOut, LyricsOut, Track } from "../api/types";
import { engine as audioEngine } from "../audio/engine";
import { useEngine, usePlayhead } from "../audio/hooks";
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

/** Transform that maps element rect `to` onto rect `from` (FLIP), anchored at the top-left corner. */
function flipFrom(from: DOMRect, to: DOMRect): string {
  const s = from.width / to.width;
  return `translate3d(${from.left - to.left}px, ${from.top - to.top}px, 0) scale(${s})`;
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
   * Open and close use only transform and opacity, so the compositor runs them without
   * repainting: the backdrop fades, the artwork flies out of the mini player's cover (FLIP),
   * and the rest of the content rises 24 px while fading in.
   */
  const animate = useCallback((dir: "in" | "out"): Animation | null => {
    const root = rootRef.current;
    if (!root || typeof root.animate !== "function") return null;
    const duration = dir === "in" ? OPEN_MS : CLOSE_MS;
    const opts = (extra: KeyframeAnimationOptions = {}): KeyframeAnimationOptions => ({
      duration, easing: EASE, fill: "both", direction: dir === "in" ? "normal" : "reverse", ...extra,
    });
    if (reducedMotion()) return root.animate([{ opacity: 0 }, { opacity: 1 }], opts({ duration: FADE_MS, easing: "linear" }));
    const art = root.querySelector<HTMLElement>("[data-np-art]");
    const mini = document.getElementById("mini-player-cover");
    if (art && mini) art.animate([{ transform: flipFrom(mini.getBoundingClientRect(), art.getBoundingClientRect()) }, { transform: "none" }], opts());
    root.querySelectorAll<HTMLElement>("[data-np-rise]").forEach((el) =>
      el.animate([{ opacity: 0, transform: "translate3d(0, 24px, 0)" }, { opacity: 1, transform: "none" }], opts({ delay: dir === "in" ? 60 : 0 })),
    );
    // The page fades in over the first half; on close it holds, then fades as the art lands.
    return root.animate([{ opacity: 0 }, { opacity: 1, offset: 0.5 }, { opacity: 1 }], opts({ easing: "linear" }));
  }, []);

  useLayoutEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
    animate("in");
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
      className="fixed inset-0 z-50 bg-[#0d0d0d] text-white outline-none [will-change:opacity]"
    >
      <div className="absolute inset-2.5 overflow-hidden rounded-[28px] bg-canvas ring-1 ring-white/[0.06]">
        <Backdrop albumId={track.album_id} />
        <div className="relative flex h-full flex-col">
          <div data-np-rise className="flex h-16 shrink-0 items-center justify-between px-6">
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
      if (!art || !bar || !column || window.innerWidth < 960) return setBox(null);
      // offsetTop-based, so the measurement ignores the running open animation's transforms.
      const top = offsetWithin(art, column.offsetParent as HTMLElement) - column.offsetTop;
      const bottom = offsetWithin(bar, column.offsetParent as HTMLElement) + bar.offsetHeight - column.offsetTop;
      setBox({ top: Math.max(0, top), height: Math.max(120, bottom - top) });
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

/**
 * Apple Music style background. The cover is reduced to a 10 px image, which leaves only its
 * colors; scaled up, it turns into smooth gradients. A static copy fills the whole screen,
 * so no corner is ever empty, and three soft-edged color fields (one per corner region) drift
 * very slowly over it. Only transforms animate, so it costs nothing per frame.
 */
function Backdrop({ albumId }: { albumId: number | null }) {
  const version = useCovers((s) => (albumId === null ? undefined : s.versions[albumId]));
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    setSrc(null);
    if (albumId === null || version === "none") return;
    let live = true;
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      if (!live) return;
      const size = 10;
      const c = document.createElement("canvas");
      c.width = c.height = size;
      const ctx = c.getContext("2d");
      if (!ctx) return;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, size, size);
      // Darken so white text keeps > 7:1 over the brightest artwork.
      ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
      ctx.fillRect(0, 0, size, size);
      setSrc(c.toDataURL());
    };
    img.src = coverUrl(albumId, version);
    return () => {
      live = false;
    };
  }, [albumId, version]);
  if (!src) return null;
  const url = { backgroundImage: `url(${src})` };
  const field =
    "np-bg-layer absolute aspect-square rounded-full bg-cover [mask-image:radial-gradient(closest-side,#000_35%,transparent)] [will-change:transform]";
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden [animation:fade-in_0.8s_ease-out]">
      {/* Base: the whole screen, flipped so its colors differ from the fields above it. */}
      <div className="absolute inset-[-10%] scale-x-[-1] bg-cover saturate-[1.3]" style={url} />
      <div className={`${field} -top-[25vmax] -left-[20vmax] w-[90vmax] [animation:np-drift-a_70s_ease-in-out_infinite_alternate]`} style={url} />
      <div
        className={`${field} -right-[25vmax] -bottom-[30vmax] w-[100vmax] rotate-180 saturate-[1.4] [animation:np-drift-b_85s_ease-in-out_infinite_alternate]`}
        style={url}
      />
      <div className={`${field} top-[30vh] left-[35vw] w-[60vmax] opacity-60 [animation:np-drift-c_95s_ease-in-out_infinite_alternate]`} style={url} />
      <div className="absolute inset-0 bg-black/30" />
    </div>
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
      className="group/art relative origin-top-left [will-change:transform]"
      onWheel={(e) => setVolume(Math.min(1, Math.max(0, volume - Math.sign(e.deltaY) * 0.04)))}
    >
      <Cover albumId={albumId} className="w-full shadow-2xl shadow-black/50" iconSize={64} rounded="rounded-[22px]" eager />
      <div className="absolute inset-x-0 bottom-0 flex h-[30%] items-center gap-3 rounded-b-[22px] bg-black/25 px-[8%] opacity-0 backdrop-blur-2xl transition-opacity duration-200 group-hover/art:opacity-100 focus-within:opacity-100">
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
                    setVersion(albumId, "none");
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
  const [embedded, setEmbedded] = useState<{ data: LyricsOut } | { error: string } | null>(null);
  const [lookup, setLookup] = useState<Lookup>({ phase: "idle" });
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const ctl = new AbortController();
    api
      .lyrics(track.id, ctl.signal)
      .then((data) => alive.current && setEmbedded({ data }))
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
  const t = usePlayhead(0.05);
  const seek = usePlayer((s) => s.seek);
  const active = activeLineIndex(lines, t);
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

