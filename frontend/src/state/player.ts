import { create } from "zustand";
import { engine, type TrackRef } from "../audio/engine";
import { hasCoreAudio, useOutput } from "../audio/output";
import type { Track } from "../api/types";
import type { Deck } from "../lib/loudness";
import { toast } from "./toasts";
import { moveItem } from "./collections";

export type Repeat = "off" | "all" | "one";

const VOLUME_KEY = "lossless-studio.volume";
const REPLAY_THRESHOLD_S = 3;

const ref = (t: Track): TrackRef => ({ id: t.id, lufs: t.integrated_lufs });

function loadVolume(): number {
  try {
    const v = Number(localStorage.getItem(VOLUME_KEY) ?? 0.8);
    return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.8;
  } catch (err) {
    console.warn("Could not load volume", err);
    return 0.8;
  }
}

/** Core Audio can join a second copy of the same song at the exact last frame. */
export function followingIndex(length: number, index: number, repeat: Repeat): number | null {
  if (length === 0) return null;
  if (repeat === "one") return hasCoreAudio ? index : null;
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
  enqueue: (tracks: Track[], next?: boolean) => void;
  moveUpcoming: (from: number, to: number) => void;
  removeUpcoming: (index: number) => void;
  clearUpcoming: () => void;
  restore: (session: PlaybackSession) => void;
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
  compare: (a: Track, b: Track) => void;
}

export type PlaybackSession = Pick<PlayerStore, "queue" | "ordered" | "index" | "shuffle" | "repeat"> & { seconds: number };

export const usePlayer = create<PlayerStore>((set, get) => {
  const preloadNext = () => {
    const { queue, index, repeat } = get();
    const i = followingIndex(queue.length, index, repeat);
    engine.setNext(i === null ? null : queue[i]!);
  };

  const playIndex = (index: number, changes: Partial<PlayerStore> = {}, startAt?: number) => {
    const track = (changes.queue ?? get().queue)[index];
    if (!track) return;
    set({ ...changes, index, nowPlaying: track });
    void engine.load(track, startAt === undefined ? { autoplay: true } : { autoplay: false, startAt });
    preloadNext();
  };

  const editUpcoming = (queue: Track[], ordered: Track[]) => {
    if (engine.getState().mode === "compare") return;
    set({ queue, ordered: get().shuffle ? ordered : queue });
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

    restore: ({ seconds, ...session }) => {
      if (!get().nowPlaying) playIndex(session.index, session, seconds);
    },

    playTracks: (items, startIndex) => {
      // Each occurrence needs its own identity when a playlist repeats a song.
      const tracks = items.map((t) => ({ ...t }));
      const start = tracks[startIndex];
      if (!start) return;
      const { shuffle } = get();
      if (shuffle) {
        const rest = tracks.filter((_, i) => i !== startIndex);
        playIndex(0, { ordered: tracks, queue: [start, ...shuffled(rest)] });
      } else {
        playIndex(startIndex, { ordered: tracks, queue: tracks });
      }
    },

    enqueue: (tracks, next = false) => {
      if (!tracks.length) return;
      if (engine.getState().mode === "compare") {
        toast.info("Exit A/B comparison to edit the queue.");
        return;
      }
      const { queue, index, ordered, repeat } = get();
      const added = tracks.map((t) => ({ ...t }));
      if (!queue.length) {
        playIndex(0, { queue: added, ordered: added }, 0);
      } else {
        const insert = (list: Track[], at: number) => next
          ? [...list.slice(0, at + 1), ...added, ...list.slice(at + 1)]
          : [...list, ...added];
        if (next && repeat === "one") set({ repeat: "off" });
        editUpcoming(insert(queue, index), insert(ordered, ordered.indexOf(queue[index]!)));
      }
      toast.success(next ? "Queued to play next" : "Added to queue");
    },

    moveUpcoming: (from, to) => {
      const { index, queue, ordered } = get();
      if (from > index && to > index) editUpcoming(moveItem(queue, from, to), ordered);
    },

    removeUpcoming: (i) => {
      const { index, queue, ordered } = get();
      if (i <= index || !queue[i]) return;
      editUpcoming(queue.filter((_, j) => i !== j), ordered.filter((t) => t !== queue[i]));
    },

    clearUpcoming: () => {
      const { index, queue, ordered } = get();
      const kept = queue.slice(0, index + 1);
      const entries = new Set(kept);
      editUpcoming(kept, ordered.filter((t) => entries.has(t)));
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
      } catch (err) {
        console.warn("Could not save volume", err);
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
        const i = current ? restored.indexOf(current) : -1;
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
      const { uid, mode, matchRate } = useOutput.getState().settings;
      if (hasCoreAudio && (uid || mode !== "shared" || matchRate)) {
        toast.info("A/B uses shared system audio. Choose System default, Shared and turn off rate matching in Settings.");
        return;
      }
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
      const active = engine.getState().activeDeck;
      const { decks } = get();
      const keep = decks[active] ? active : active === "A" ? "B" : "A";
      const track = decks[keep];
      engine.exitCompare(keep, track ?? undefined);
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
  engine.setNext(following === null ? null : queue[following]!);
});

engine.on("ended", () => {
  const { nowPlaying, queue, index, repeat } = usePlayer.getState();
  if (engine.getState().mode === "compare") {
    engine.seek(0); // comparisons stop at the end, ready to replay
    return;
  }
  if (!nowPlaying) return;
  if (repeat === "one") {
    void engine.load(nowPlaying, { autoplay: true });
    if (hasCoreAudio) engine.setNext(nowPlaying);
    return;
  }
  const i = followingIndex(queue.length, index, repeat);
  if (i === null) {
    engine.seek(0);
    return;
  }
  // The preloaded handoff did not happen in time (e.g. a throttled background tab).
  usePlayer.setState({ index: i, nowPlaying: queue[i]! });
  void engine.load(queue[i]!, { autoplay: true });
  const after = followingIndex(queue.length, i, repeat);
  engine.setNext(after === null ? null : queue[after]!);
});

function get() {
  return usePlayer.getState();
}

engine.setVolume(usePlayer.getState().volume);
