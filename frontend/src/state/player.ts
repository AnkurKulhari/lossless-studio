import { create } from "zustand";
import { engine, type TrackRef } from "../audio/engine";
import type { Track } from "../api/types";
import type { Deck } from "../lib/loudness";
import { toast } from "./toasts";

export type Repeat = "off" | "all" | "one";

const VOLUME_KEY = "lossless-studio.volume";
const REPLAY_THRESHOLD_S = 3;

const ref = (t: Track): TrackRef => ({ id: t.id, lufs: t.integrated_lufs });

function loadVolume(): number {
  try {
    const v = Number(localStorage.getItem(VOLUME_KEY));
    return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.8;
  } catch {
    return 0.8;
  }
}

/** Index to preload after `index`, or `null` when playback should stop (or repeat the track). */
export function followingIndex(length: number, index: number, repeat: Repeat): number | null {
  if (length === 0 || repeat === "one") return null;
  if (index + 1 < length) return index + 1;
  return repeat === "all" ? 0 : null;
}

export function shuffled<T>(items: readonly T[], random: () => number = Math.random): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

interface PlayerStore {
  queue: Track[];
  /** Queue in its original order, restored when shuffle is turned off. */
  ordered: Track[];
  index: number;
  nowPlaying: Track | null;
  shuffle: boolean;
  repeat: Repeat;
  volume: number;
  /** The A/B comparison queue. */
  decks: Record<Deck, Track | null>;

  playTracks: (tracks: Track[], startIndex: number) => void;
  /** Play the queue item at `index` without reordering the queue. */
  jumpTo: (index: number) => void;
  togglePlay: () => void;
  next: () => void;
  prev: () => void;
  seek: (seconds: number) => void;
  setVolume: (v: number) => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;

  setDeck: (deck: Deck, track: Track | null) => void;
  swapDecks: () => void;
  startCompare: (deck?: Deck, autoplay?: boolean) => void;
  exitCompare: () => void;
  selectDeck: (deck: Deck) => void;
  toggleDeck: () => void;
  compare: (a: Track, b: Track) => void;
}

export const usePlayer = create<PlayerStore>((set, get) => {
  const preloadNext = () => {
    const { queue, index, repeat } = get();
    const i = followingIndex(queue.length, index, repeat);
    engine.setNext(i === null ? null : queue[i]!.id);
  };

  const playIndex = (index: number) => {
    const track = get().queue[index];
    if (!track) return;
    set({ index, nowPlaying: track });
    void engine.load(track.id, { autoplay: true });
    preloadNext();
  };

  return {
    queue: [],
    ordered: [],
    index: 0,
    nowPlaying: null,
    shuffle: false,
    repeat: "off",
    volume: loadVolume(),
    decks: { A: null, B: null },

    playTracks: (tracks, startIndex) => {
      const start = tracks[startIndex];
      if (!start) return;
      const { shuffle } = get();
      if (shuffle) {
        const rest = tracks.filter((_, i) => i !== startIndex);
        set({ ordered: tracks, queue: [start, ...shuffled(rest)] });
        playIndex(0);
      } else {
        set({ ordered: tracks, queue: tracks });
        playIndex(startIndex);
      }
    },

    jumpTo: (index) => {
      if (engine.getState().mode !== "compare") playIndex(index);
    },
    togglePlay: () => {
      const { nowPlaying } = get();
      if (!nowPlaying) return;
      if (engine.getState().playing) engine.pause();
      else void engine.play();
    },

    next: () => {
      const { queue, index, repeat } = get();
      if (engine.getState().mode === "compare") return;
      const i = index + 1 < queue.length ? index + 1 : repeat === "all" ? 0 : null;
      if (i === null) {
        engine.pause();
        engine.seek(0);
      } else playIndex(i);
    },

    prev: () => {
      const { queue, index, repeat } = get();
      if (engine.getState().mode === "compare" || queue.length === 0) return;
      if (engine.getCurrentTime() > REPLAY_THRESHOLD_S || (index === 0 && repeat !== "all")) {
        engine.seek(0);
      } else {
        playIndex(index === 0 ? queue.length - 1 : index - 1);
      }
    },

    seek: (seconds) => engine.seek(seconds),

    setVolume: (volume) => {
      engine.setVolume(volume);
      set({ volume });
      try {
        localStorage.setItem(VOLUME_KEY, String(volume));
      } catch {
        /* storage unavailable: volume just won't persist */
      }
    },

    toggleShuffle: () => {
      const { shuffle, queue, ordered, index } = get();
      const current = queue[index];
      if (!shuffle) {
        const rest = queue.filter((_, i) => i !== index);
        set({ shuffle: true, ordered: queue, queue: current ? [current, ...shuffled(rest)] : [], index: 0 });
      } else {
        const restored = ordered.length ? ordered : queue;
        const i = current ? restored.findIndex((t) => t.id === current.id) : -1;
        set({ shuffle: false, queue: restored, index: Math.max(0, i) });
      }
      if (engine.getState().mode === "single") preloadNext();
    },

    cycleRepeat: () => {
      const order: Repeat[] = ["off", "all", "one"];
      const repeat = order[(order.indexOf(get().repeat) + 1) % order.length]!;
      set({ repeat });
      if (engine.getState().mode === "single") preloadNext();
    },

    setDeck: (deck, track) => {
      const other = deck === "A" ? "B" : "A";
      if (track && get().decks[other]?.id === track.id) {
        toast.info("Deck A and Deck B need two different files to compare.");
        return;
      }
      const decks = { ...get().decks, [deck]: track };
      set({ decks });
      if (engine.getState().mode === "compare") {
        // Replacing a deck while comparing: reload the pair, keeping the timeline.
        if (decks.A && decks.B) {
          const active = engine.getState().activeDeck;
          void engine.enterCompare(ref(decks.A), ref(decks.B), active);
          set({ nowPlaying: decks[active] });
        } else {
          get().exitCompare();
        }
      }
    },

    swapDecks: () => {
      const { A, B } = get().decks;
      set({ decks: { A: B, B: A } });
      if (engine.getState().mode === "compare" && A && B) {
        const active = engine.getState().activeDeck;
        void engine.enterCompare(ref(B), ref(A), active);
        set({ nowPlaying: active === "A" ? B : A });
      }
    },

    startCompare: (deck = "A", autoplay) => {
      const { A, B } = get().decks;
      if (!A || !B) {
        toast.info("Add a track to both Deck A and Deck B to compare.");
        return;
      }
      void engine.enterCompare(ref(A), ref(B), deck, autoplay === undefined ? {} : { autoplay });
      set({ nowPlaying: deck === "A" ? A : B });
    },

    exitCompare: () => {
      if (engine.getState().mode !== "compare") return;
      const keep = engine.getState().activeDeck;
      const track = get().decks[keep];
      engine.exitCompare(keep);
      if (!track) return;
      const { queue } = get();
      const i = queue.findIndex((t) => t.id === track.id);
      if (i >= 0) set({ index: i, nowPlaying: track });
      else set({ queue: [track], ordered: [track], index: 0, nowPlaying: track });
      preloadNext();
    },

    selectDeck: (deck) => {
      const track = get().decks[deck];
      if (!track) return;
      if (engine.getState().mode !== "compare") {
        get().startCompare(deck);
        return;
      }
      engine.selectDeck(deck);
      set({ nowPlaying: track });
    },

    toggleDeck: () => {
      const s = engine.getState();
      get().selectDeck(s.mode === "compare" && s.activeDeck === "A" ? "B" : "A");
    },

    compare: (a, b) => {
      set({ decks: { A: a, B: b } });
      get().startCompare("A", true);
    },
  };
});

// Engine -> store: gapless handoff and end of playback.
engine.on("trackchange", (trackId) => {
  const { queue, index, repeat } = get();
  const expected = followingIndex(queue.length, index, repeat);
  const i = expected !== null && queue[expected]?.id === trackId ? expected : queue.findIndex((t) => t.id === trackId);
  if (i < 0) return;
  usePlayer.setState({ index: i, nowPlaying: queue[i]! });
  const following = followingIndex(queue.length, i, repeat);
  engine.setNext(following === null ? null : queue[following]!.id);
});

engine.on("ended", () => {
  const { nowPlaying, queue, index, repeat } = usePlayer.getState();
  if (engine.getState().mode === "compare") {
    engine.seek(0); // comparisons stop at the end, ready to replay
    return;
  }
  if (!nowPlaying) return;
  if (repeat === "one") {
    void engine.load(nowPlaying.id, { autoplay: true });
    return;
  }
  const i = followingIndex(queue.length, index, repeat);
  if (i === null) {
    engine.seek(0);
    return;
  }
  // The preloaded handoff did not happen in time (e.g. a throttled background tab).
  usePlayer.setState({ index: i, nowPlaying: queue[i]! });
  void engine.load(queue[i]!.id, { autoplay: true });
  const after = followingIndex(queue.length, i, repeat);
  engine.setNext(after === null ? null : queue[after]!.id);
});

function get() {
  return usePlayer.getState();
}

engine.setVolume(usePlayer.getState().volume);
