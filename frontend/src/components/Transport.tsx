import {
  AudioWaveform,
  ChevronUp,
  GitCompareArrows,
  ListMusic,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api/client";
import { useEngine, usePlayhead } from "../audio/hooks";
import { formatRemaining, formatSignedDb, formatSpec, formatTime } from "../lib/format";
import { trackArtist, trackTitle } from "../lib/quality";
import { usePlayer } from "../state/player";
import { toast } from "../state/toasts";
import { useUi } from "../state/ui";
import { QualityBadge } from "./Badges";
import { Cover } from "./Cover";
import { HeartButton } from "./TrackActions";
import { Slider } from "./Slider";

function IconButton({
  label,
  onClick,
  active,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={`grid size-8 place-items-center rounded-full transition enabled:active:scale-90 disabled:opacity-35 ${
        active ? "bg-white/[0.12] text-white" : "text-white/70 enabled:hover:bg-white/[0.06] enabled:hover:text-white"
      }`}
    >
      {children}
    </button>
  );
}

function Progress({ trackId, duration, disabled }: { trackId: number | null; duration: number; disabled: boolean }) {
  const playhead = usePlayhead();
  const seek = usePlayer((s) => s.seek);
  const [peaks, setPeaks] = useState<number[]>();
  useEffect(() => {
    if (trackId === null) return;
    const ctl = new AbortController();
    // Avoid starting a decode for each song skipped in rapid succession.
    const timer = setTimeout(() => {
      api.waveform(trackId, ctl.signal).then((values) => {
        if (!ctl.signal.aborted) setPeaks(values);
      }).catch((err) => {
        if (!ctl.signal.aborted) console.warn("Waveform unavailable", err);
      });
    }, 200);
    return () => { clearTimeout(timer); ctl.abort(); };
  }, [trackId]);
  const [scrub, setScrub] = useState<number | null>(null);
  const elapsed = scrub ?? playhead;
  return (
    <div className="flex items-center gap-2 text-[10.5px] text-white/50 tabular-nums">
      <span className="w-9 text-right">{formatTime(disabled ? 0 : elapsed)}</span>
      <Slider
        className="flex-1"
        label="Playback position"
        peaks={peaks}
        value={disabled ? 0 : elapsed}
        max={duration > 0 ? duration : 1}
        step={undefined}
        valueText={`${formatTime(elapsed)} of ${formatTime(duration)}`}
        disabled={disabled || duration <= 0}
        onChange={setScrub}
        onCommit={(v) => {
          setScrub(null);
          seek(v);
        }}
      />
      <span className="w-9">{disabled ? "–:––" : formatRemaining(elapsed, duration)}</span>
    </div>
  );
}

export function VolumeControl({ wide = false }: { wide?: boolean }) {
  const volume = usePlayer((s) => s.volume);
  const setVolume = usePlayer((s) => s.setVolume);
  const before = useRef(volume || 0.8);
  const Icon = volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  return (
    <div className={wide ? "flex w-full items-center gap-2" : "flex items-center gap-1"}>
      <IconButton
        label={volume === 0 ? "Unmute" : "Mute"}
        onClick={() => {
          if (volume === 0) setVolume(before.current);
          else {
            before.current = volume;
            setVolume(0);
          }
        }}
      >
        <Icon size={17} />
      </IconButton>
      <Slider
        className={wide ? "flex-1" : "w-24"}
        label="Volume"
        value={volume}
        step={0.01}
        valueText={`${Math.round(volume * 100)}%`}
        onChange={setVolume}
      />
    </div>
  );
}

function DeckToggle() {
  const engine = useEngine();
  const decks = usePlayer((s) => s.decks);
  const selectDeck = usePlayer((s) => s.selectDeck);
  const setAbPanelOpen = useUi((s) => s.setAbPanelOpen);
  const comparing = engine.mode === "compare";
  const ready = !!decks.A && !!decks.B;

  const pick = (d: "A" | "B") => {
    if (!ready) {
      setAbPanelOpen(true);
      toast.info("Add a track to Deck A and Deck B to compare.");
      return;
    }
    selectDeck(d);
  };

  const trim = comparing && engine.matched ? engine.trimDb[engine.activeDeck] : null;

  return (
    <div className="flex shrink-0 flex-col items-center gap-0.5" role="group" aria-label="A/B master toggle">
      <div className="flex rounded-lg bg-white/[0.07] p-0.5">
        {(["A", "B"] as const).map((d) => {
          const on = comparing && engine.activeDeck === d;
          return (
            <button
              key={d}
              type="button"
              aria-pressed={on}
              aria-label={`Deck ${d}${decks[d] ? `: ${trackTitle(decks[d]!)}` : " (empty)"}`}
              title={decks[d] ? `Deck ${d}: ${trackTitle(decks[d]!)} (press ${d})` : `Deck ${d} is empty`}
              onClick={() => pick(d)}
              className={`h-6 w-8 rounded-md text-[12px] font-bold transition active:scale-95 ${
                on ? "bg-white text-black shadow" : decks[d] ? "text-white/70 hover:bg-white/10" : "text-white/30 hover:bg-white/10"
              }`}
            >
              {d}
            </button>
          );
        })}
      </div>
      <span className="h-3 text-[9.5px] leading-3 text-white/45 tabular-nums" title="Gain trim that matches both decks to the quieter Integrated LUFS">
        {comparing ? (engine.matched ? `${formatSignedDb(trim ?? 0)} dB` : "unmatched") : "A/B"}
      </span>
    </div>
  );
}

export function PlaybackControls() {
  const engine = useEngine();
  const comparing = engine.mode === "compare";
  const idle = usePlayer((s) => !s.nowPlaying);
  const shuffle = usePlayer((s) => s.shuffle);
  const repeat = usePlayer((s) => s.repeat);
  const togglePlay = usePlayer((s) => s.togglePlay);
  const next = usePlayer((s) => s.next);
  const prev = usePlayer((s) => s.prev);
  const toggleShuffle = usePlayer((s) => s.toggleShuffle);
  const cycleRepeat = usePlayer((s) => s.cycleRepeat);

  return (
    <div className="flex min-w-0 flex-col items-center gap-1">
      <div className="flex items-center gap-1">
        <IconButton label="Shuffle" active={shuffle} onClick={toggleShuffle} disabled={comparing}>
          <Shuffle size={15} />
        </IconButton>
        <IconButton label="Previous" onClick={prev} disabled={idle || comparing}>
          <SkipBack size={17} fill="currentColor" />
        </IconButton>
        <button
          type="button"
          aria-label={engine.playing ? "Pause" : "Play"}
          disabled={idle}
          onClick={togglePlay}
          className="mx-1.5 grid size-9 place-items-center rounded-full bg-white text-black transition enabled:hover:scale-105 enabled:active:scale-95 disabled:opacity-30"
        >
          {engine.playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" className="ml-0.5" />}
        </button>
        <IconButton label="Next" onClick={next} disabled={idle || comparing}>
          <SkipForward size={17} fill="currentColor" />
        </IconButton>
        <IconButton
          label={repeat === "off" ? "Repeat off" : repeat === "all" ? "Repeat all" : "Repeat one"}
          active={repeat !== "off"}
          onClick={cycleRepeat}
          disabled={comparing}
        >
          {repeat === "one" ? <Repeat1 size={15} /> : <Repeat size={15} />}
        </IconButton>
      </div>
      <div className="w-full max-w-[520px]">
        <Progress key={engine.trackId} trackId={engine.trackId} duration={engine.duration} disabled={idle} />
      </div>
    </div>
  );
}

export function Transport() {
  const engine = useEngine();
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const decks = usePlayer((s) => s.decks);
  const inspectId = useUi((s) => s.inspectId);
  const setNowPlayingOpen = useUi((s) => s.setNowPlayingOpen);
  const inspect = useUi((s) => s.inspect);
  const abOpen = useUi((s) => s.abPanelOpen);
  const setAbPanelOpen = useUi((s) => s.setAbPanelOpen);

  const comparing = engine.mode === "compare";
  const idle = !nowPlaying;

  useEffect(() => {
    if (engine.error) toast.error(engine.error);
  }, [engine.error]);

  const toggleInspector = () => {
    if (inspectId !== null) inspect(null);
    else if (nowPlaying) inspect(nowPlaying.id);
    else toast.info("Play a track, or click a quality badge, to inspect it.");
  };

  const deckCount = Number(!!decks.A) + Number(!!decks.B);
  const quality = nowPlaying && nowPlaying.status === "ok" ? formatSpec(nowPlaying.bit_depth, nowPlaying.sample_rate) : null;
  return (
    <footer
      id="mini-player"
      aria-label="Now playing"
      className="absolute right-3 bottom-3 left-4 z-40 grid h-[80px] grid-cols-[minmax(220px,1fr)_minmax(340px,1.3fr)_minmax(220px,1fr)] items-center gap-6 rounded-[22px] bg-surface/95 px-3 pr-4 shadow-2xl shadow-black/60 ring-1 ring-white/[0.06] backdrop-blur-xl"
    >
      {/* Track */}
      <div className="flex min-w-0 items-center gap-3">
        <button
          type="button"
          id="mini-player-cover"
          aria-label="Open Now Playing"
          title="Open Now Playing"
          disabled={idle}
          onClick={() => setNowPlayingOpen(true)}
          className="shrink-0 rounded-[14px] transition enabled:hover:brightness-110 enabled:active:scale-95"
        >
          <Cover albumId={nowPlaying?.album_id ?? null} className="size-14" iconSize={20} rounded="rounded-[14px]" />
        </button>
        <button
          type="button"
          disabled={idle}
          onClick={() => setNowPlayingOpen(true)}
          aria-label={nowPlaying ? `Open Now Playing: ${trackTitle(nowPlaying)}` : "Not Playing"}
          className="min-w-0 text-left"
        >
          <div className="truncate text-[13.5px] leading-[18px] font-semibold text-white">{nowPlaying ? trackTitle(nowPlaying) : "Not Playing"}</div>
          <div className="truncate text-[12.5px] leading-[18px] text-white/55">{nowPlaying ? trackArtist(nowPlaying) : "Choose a track to start"}</div>
        </button>
        {nowPlaying && <HeartButton kind="songs" value={nowPlaying.file_path} label={trackTitle(nowPlaying)} />}
        {nowPlaying && nowPlaying.status === "ok" && (
          <QualityBadge track={nowPlaying} compact onClick={() => inspect(nowPlaying.id)} className="ml-1 hidden xl:inline-flex" />
        )}
      </div>

      <PlaybackControls />

      {/* Tools */}
      <div className="flex min-w-0 items-center justify-end gap-1.5">
        {quality && <span className="mr-1 hidden text-[11.5px] text-white/40 tabular-nums 2xl:inline">{quality}</span>}
        <DeckToggle />
        <VolumeControl />
        <IconButton
          label={inspectId !== null ? "Close spectrogram and DSP inspector" : "Open spectrogram and DSP inspector"}
          active={inspectId !== null}
          onClick={toggleInspector}
        >
          <AudioWaveform size={17} />
        </IconButton>
        <div className="relative">
          <IconButton
            label={abOpen ? "Close A/B comparison queue" : "Open A/B comparison queue"}
            active={abOpen || comparing}
            onClick={() => setAbPanelOpen(!abOpen)}
          >
            <GitCompareArrows size={17} />
          </IconButton>
          {deckCount > 0 && (
            <span className="pointer-events-none absolute -top-0.5 -right-0.5 grid size-3.5 place-items-center rounded-full bg-white text-[9px] font-bold text-black tabular-nums">
              {deckCount}
            </span>
          )}
        </div>
        <IconButton label="Open Up Next" onClick={() => setNowPlayingOpen(true, "queue")} disabled={idle || comparing}>
          <ListMusic size={17} />
        </IconButton>
        <IconButton label="Open Now Playing" onClick={() => setNowPlayingOpen(true)} disabled={idle}>
          <ChevronUp size={18} />
        </IconButton>
      </div>
    </footer>
  );
}
