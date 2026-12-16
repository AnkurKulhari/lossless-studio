import { ArrowLeftRight, GitCompareArrows, Play, Square, X } from "lucide-react";
import { useEffect } from "react";
import { useEngine } from "../audio/hooks";
import type { Track } from "../api/types";
import { formatDb, formatSignedDb, formatSpec } from "../lib/format";
import { matchLoudness, type Deck } from "../lib/loudness";
import { trackArtist, trackTitle } from "../lib/quality";
import { usePlayer } from "../state/player";
import { useUi } from "../state/ui";
import { Cover } from "./Cover";

function DeckSlot({ deck, track, active, trim }: { deck: Deck; track: Track | null; active: boolean; trim: number | null }) {
  const setDeck = usePlayer((s) => s.setDeck);
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const canUseNowPlaying = !!nowPlaying && nowPlaying.id !== track?.id;

  return (
    <div className={`rounded-xl border p-2.5 transition ${active ? "border-accent/60 bg-accent/10" : "border-hairline bg-white/[0.04]"}`}>
      <div className="flex items-center gap-2.5">
        <span
          className={`grid size-7 shrink-0 place-items-center rounded-lg text-[13px] font-bold ${
            active ? "bg-accent text-white" : "bg-white/10 text-white/75"
          }`}
        >
          {deck}
        </span>
        {track ? (
          <>
            <Cover albumId={track.album_id} className="size-10" iconSize={16} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] font-medium text-white">{trackTitle(track)}</div>
              <div className="truncate text-[11.5px] text-white/50">{trackArtist(track)}</div>
              <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] whitespace-nowrap text-white/45 tabular-nums">
                <span>{formatSpec(track.bit_depth, track.sample_rate)}</span>
                <span>{track.integrated_lufs != null ? `${formatDb(track.integrated_lufs)} LUFS` : "LUFS n/a"}</span>
                {trim !== null && <span className="text-white/70">{formatSignedDb(trim)} dB</span>}
              </div>
            </div>
            <button
              type="button"
              aria-label={`Remove Deck ${deck}`}
              onClick={() => setDeck(deck, null)}
              className="grid size-6 shrink-0 place-items-center rounded-full text-white/50 transition hover:bg-white/10 hover:text-white"
            >
              <X size={13} />
            </button>
          </>
        ) : (
          <p className="flex-1 text-[12px] leading-snug text-white/45">Empty. Hover a track row and press {deck}.</p>
        )}
      </div>
      {canUseNowPlaying && (
        <button
          type="button"
          onClick={() => setDeck(deck, nowPlaying)}
          className="mt-2 inline-flex items-center gap-1.5 rounded-md bg-white/[0.08] px-2 py-1 text-[11px] text-white/75 transition hover:bg-white/15 hover:text-white"
        >
          <Play size={10} fill="currentColor" /> Use now playing
        </button>
      )}
    </div>
  );
}

export function ABPanel() {
  const open = useUi((s) => s.abPanelOpen);
  const setOpen = useUi((s) => s.setAbPanelOpen);
  const decks = usePlayer((s) => s.decks);
  const swapDecks = usePlayer((s) => s.swapDecks);
  const startCompare = usePlayer((s) => s.startCompare);
  const exitCompare = usePlayer((s) => s.exitCompare);
  const engine = useEngine();
  const comparing = engine.mode === "compare";

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  if (!open) return null;

  const preview = matchLoudness(decks.A?.integrated_lufs, decks.B?.integrated_lufs);
  const trims = comparing ? engine.trimDb : preview.db;
  const matched = comparing ? engine.matched : preview.matched;
  const both = !!decks.A && !!decks.B;
  const target =
    both && matched ? Math.min(decks.A!.integrated_lufs!, decks.B!.integrated_lufs!) : null;

  return (
    <section
      role="dialog"
      aria-label="A/B comparison queue"
      className="absolute right-3 bottom-[104px] z-40 w-[360px] rounded-2xl border border-hairline bg-chrome/85 p-3 shadow-2xl shadow-black/60 backdrop-blur-xl [animation:pop-in_0.18s_ease-out]"
    >
      <header className="mb-2.5 flex items-center justify-between">
        <h3 className="flex items-center gap-2 text-[13px] font-semibold text-white">
          <GitCompareArrows size={15} className="text-accent" /> A/B Comparison
        </h3>
        <button
          type="button"
          aria-label="Close A/B comparison queue"
          onClick={() => setOpen(false)}
          className="grid size-6 place-items-center rounded-full text-white/60 transition hover:bg-white/10 hover:text-white"
        >
          <X size={14} />
        </button>
      </header>

      <div className="space-y-2">
        <DeckSlot deck="A" track={decks.A} active={comparing && engine.activeDeck === "A"} trim={both && matched ? trims.A : null} />
        <DeckSlot deck="B" track={decks.B} active={comparing && engine.activeDeck === "B"} trim={both && matched ? trims.B : null} />
      </div>

      <p className="mt-2.5 text-[11.5px] leading-snug text-white/50 tabular-nums" aria-live="polite">
        {!both
          ? "Fill both decks to compare them at the same timestamp."
          : matched
            ? `Louder deck is lowered so both sit at ${formatDb(target)} LUFS.`
            : "Integrated LUFS is missing for a deck, so levels are not matched."}
      </p>

      <div className="mt-3 flex gap-2">
        {comparing ? (
          <button
            type="button"
            onClick={exitCompare}
            className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-white/10 text-[12px] font-semibold text-white transition hover:bg-white/20 active:scale-[0.98]"
          >
            <Square size={11} fill="currentColor" /> Exit comparison
          </button>
        ) : (
          <button
            type="button"
            disabled={!both}
            onClick={() => startCompare("A")}
            className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-accent text-[12px] font-semibold text-white transition enabled:hover:brightness-110 enabled:active:scale-[0.98] disabled:opacity-40"
          >
            <Play size={11} fill="currentColor" /> Start comparison
          </button>
        )}
        <button
          type="button"
          disabled={!both}
          onClick={swapDecks}
          aria-label="Swap Deck A and Deck B"
          title="Swap decks"
          className="grid h-8 w-9 place-items-center rounded-lg bg-white/10 text-white/80 transition enabled:hover:bg-white/20 disabled:opacity-40"
        >
          <ArrowLeftRight size={14} />
        </button>
      </div>
      <p className="mt-2 text-[10.5px] text-white/35">Press A or B to switch decks while comparing.</p>
    </section>
  );
}
