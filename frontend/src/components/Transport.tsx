import {
  AudioWaveform,
  GitCompareArrows,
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
import { useEngine, usePlayhead } from "../audio/hooks";
import { formatRemaining, formatSignedDb, formatSpec, formatTime } from "../lib/format";
import { trackArtist, trackTitle } from "../lib/quality";
import { usePlayer } from "../state/player";
import { toast } from "../state/toasts";
import { useUi } from "../state/ui";
import { QualityBadge } from "./Badges";
import { Cover } from "./Cover";
import { Slider } from "./Slider";

function IconButton({
  label,
  onClick,
  active,
  disabled,
  children,
  className = "",
}: {
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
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
        active ? "text-accent" : "text-white/75 enabled:hover:text-white"
      } ${className}`}
    >
      {children}
    </button>
  );
}

function Progress({ duration, disabled }: { duration: number; disabled: boolean }) {
  const playhead = usePlayhead();
  const seek = usePlayer((s) => s.seek);
  const [scrub, setScrub] = useState<number | null>(null);
  const elapsed = scrub ?? playhead;
  return (
    <div className="flex items-center gap-2 text-[10.5px] text-white/50 tabular-nums">
      <span className="w-9 text-right">{formatTime(disabled ? 0 : elapsed)}</span>
      <Slider
        className="flex-1"
        label="Playback position"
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

function VolumeControl() {
  const volume = usePlayer((s) => s.volume);
  const setVolume = usePlayer((s) => s.setVolume);
  const before = useRef(volume || 0.8);
  const Icon = volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  return (
    <div className="flex items-center gap-1">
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
        className="w-24"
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
      <div className="flex rounded-lg border border-hairline bg-white/[0.07] p-0.5">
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
                on ? "bg-accent text-white shadow" : decks[d] ? "text-white/70 hover:bg-white/10" : "text-white/30 hover:bg-white/10"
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

export function Transport() {
  const engine = useEngine();
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const shuffle = usePlayer((s) => s.shuffle);
  const repeat = usePlayer((s) => s.repeat);
  const togglePlay = usePlayer((s) => s.togglePlay);
  const next = usePlayer((s) => s.next);
  const prev = usePlayer((s) => s.prev);
  const toggleShuffle = usePlayer((s) => s.toggleShuffle);
  const cycleRepeat = usePlayer((s) => s.cycleRepeat);
  const decks = usePlayer((s) => s.decks);
  const inspectId = useUi((s) => s.inspectId);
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

  return (
    <footer
      className="absolute inset-x-3 bottom-3 z-40 grid h-[76px] grid-cols-[auto_minmax(340px,1fr)_auto] items-center gap-4 rounded-2xl border border-hairline bg-chrome/80 px-4 shadow-2xl shadow-black/50 backdrop-blur-xl"
      aria-label="Now playing"
    >
      <div className="flex items-center gap-0.5">
        <IconButton label="Shuffle" active={shuffle} onClick={toggleShuffle} disabled={comparing}>
          <Shuffle size={16} />
        </IconButton>
        <IconButton label="Previous" onClick={prev} disabled={idle || comparing}>
          <SkipBack size={19} fill="currentColor" />
        </IconButton>
        <button
          type="button"
          aria-label={engine.playing ? "Pause" : "Play"}
          disabled={idle}
          onClick={togglePlay}
          className="mx-1 grid size-10 place-items-center rounded-full bg-white/[0.12] text-white transition enabled:hover:bg-white/20 enabled:active:scale-90 disabled:opacity-35"
        >
          {engine.playing ? <Pause size={19} fill="currentColor" /> : <Play size={19} fill="currentColor" className="ml-0.5" />}
        </button>
        <IconButton label="Next" onClick={next} disabled={idle || comparing}>
          <SkipForward size={19} fill="currentColor" />
        </IconButton>
        <IconButton
          label={repeat === "off" ? "Repeat off" : repeat === "all" ? "Repeat all" : "Repeat one"}
          active={repeat !== "off"}
          onClick={cycleRepeat}
          disabled={comparing}
        >
          {repeat === "one" ? <Repeat1 size={16} /> : <Repeat size={16} />}
        </IconButton>
        <div className="ml-3">
          <VolumeControl />
        </div>
      </div>

      <div className="mx-auto flex h-[60px] w-full max-w-[640px] min-w-0 items-center gap-3 rounded-xl border border-hairline bg-black/25 px-2.5 shadow-inner shadow-black/30">
        <Cover albumId={nowPlaying?.album_id ?? null} className="size-11" iconSize={18} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] leading-4 font-medium text-white">
                {nowPlaying ? trackTitle(nowPlaying) : "Not Playing"}
              </div>
              <div className="truncate text-[11.5px] leading-4 text-white/50">
                {nowPlaying
                  ? `${trackArtist(nowPlaying)}${nowPlaying.album ? ` — ${nowPlaying.album}` : ""}`
                  : "Choose a track to start"}
              </div>
            </div>
            {nowPlaying && nowPlaying.status === "ok" && (
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="hidden text-[10.5px] text-white/40 tabular-nums lg:inline">
                  {formatSpec(nowPlaying.bit_depth, nowPlaying.sample_rate)}
                </span>
                <QualityBadge track={nowPlaying} compact onClick={() => inspect(nowPlaying.id)} />
              </div>
            )}
          </div>
          <Progress duration={engine.duration} disabled={idle} />
        </div>
        <DeckToggle />
      </div>

      <div className="flex items-center justify-end gap-1">
        <IconButton
          label={inspectId !== null ? "Close spectrogram and DSP inspector" : "Open spectrogram and DSP inspector"}
          active={inspectId !== null}
          onClick={toggleInspector}
        >
          <AudioWaveform size={18} />
        </IconButton>
        <div className="relative">
          <IconButton
            label={abOpen ? "Close A/B comparison queue" : "Open A/B comparison queue"}
            active={abOpen || comparing}
            onClick={() => setAbPanelOpen(!abOpen)}
          >
            <GitCompareArrows size={18} />
          </IconButton>
          {deckCount > 0 && (
            <span className="pointer-events-none absolute -top-0.5 -right-0.5 grid size-3.5 place-items-center rounded-full bg-accent text-[9px] font-bold text-white tabular-nums">
              {deckCount}
            </span>
          )}
        </div>
      </div>
    </footer>
  );
}
