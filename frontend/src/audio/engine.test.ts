import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioEngine } from "./engine";

class FakeParam {
  value = 0;
  setValueAtTime(v: number) {
    this.value = v;
  }
  setTargetAtTime(v: number) {
    this.value = v;
  }
  cancelScheduledValues() {}
}
class FakeGain {
  gain = new FakeParam();
  connect<T>(next: T): T {
    return next;
  }
}
class FakeContext {
  currentTime = 0;
  destination = {};
  createGain() {
    return new FakeGain();
  }
  createMediaElementSource() {
    return { connect: <T>(n: T) => n };
  }
  resume() {
    return Promise.resolve();
  }
}
class FakeAudio extends EventTarget {
  static all: FakeAudio[] = [];
  src = "";
  currentTime = 0;
  duration = 100;
  paused = true;
  ended = false;
  readyState = 4;
  error = null;
  preload = "";
  constructor() {
    super();
    FakeAudio.all.push(this);
  }
  play() {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
  load() {}
  removeAttribute(name: string) {
    if (name === "src") this.src = "";
  }
  getAttribute(name: string) {
    return name === "src" && this.src ? this.src : null;
  }
}

const A = { id: 1, lufs: -13 };
const B = { id: 2, lufs: -19 };

let engine: AudioEngine;
const el = (i: number) => FakeAudio.all[i]!;
/** The gain node behind voice `i`, read through the engine's private state. */
const gainOf = (i: number) => (engine as unknown as { voices: { gain: FakeGain }[] }).voices[i]!.gain.gain.value;

beforeEach(() => {
  FakeAudio.all = [];
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("MediaError", { MEDIA_ERR_NETWORK: 2, MEDIA_ERR_DECODE: 3, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 });
  engine = new AudioEngine();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("A/B comparison", () => {
  it("streams each deck from the range-capable endpoint", async () => {
    await engine.enterCompare(A, B, "A", { autoplay: false });
    expect(FakeAudio.all.map((a) => a.src).sort()).toEqual(["/api/tracks/1/stream", "/api/tracks/2/stream"]);
  });

  it("opens only the active deck and trims the louder deck to the quieter one", async () => {
    await engine.enterCompare(A, B, "A", { autoplay: false });
    const s = engine.getState();
    expect(s.mode).toBe("compare");
    expect(s.matched).toBe(true);
    expect(s.trimDb).toEqual({ A: -6, B: 0 });
    // Deck A is -13 LUFS and Deck B is -19: A is attenuated by 6 dB, B is untouched.
    expect(gainOf(0)).toBeCloseTo(10 ** (-6 / 20), 5);
    expect(gainOf(1)).toBe(0);

    engine.selectDeck("B");
    expect(gainOf(0)).toBe(0);
    expect(gainOf(1)).toBe(1);
  });

  it("switches decks at the same timestamp", async () => {
    await engine.enterCompare(A, B, "A", { autoplay: false });
    el(0).currentTime = 42.5;
    el(1).currentTime = 41; // drifted
    engine.selectDeck("B");
    expect(el(1).currentTime).toBe(42.5);
    expect(engine.getState().trackId).toBe(2);
    expect(engine.getCurrentTime()).toBe(42.5);
  });

  it("plays, pauses and seeks both decks together", async () => {
    await engine.enterCompare(A, B, "A", { autoplay: false });
    await engine.play();
    expect(el(0).paused).toBe(false);
    expect(el(1).paused).toBe(false);
    engine.seek(30);
    expect([el(0).currentTime, el(1).currentTime]).toEqual([30, 30]);
    engine.pause();
    expect([el(0).paused, el(1).paused]).toEqual([true, true]);
  });

  it("pulls a drifting deck back onto the audible timeline", async () => {
    vi.useFakeTimers();
    await engine.enterCompare(A, B, "A", { autoplay: false });
    await engine.play();
    el(0).currentTime = 10;
    el(1).currentTime = 10.2;
    vi.advanceTimersByTime(25 * 8);
    expect(el(1).currentTime).toBe(10);
  });

  it("leaves matching off when a deck has no Integrated LUFS", async () => {
    await engine.enterCompare(A, { id: 2, lufs: null }, "A", { autoplay: false });
    expect(engine.getState().matched).toBe(false);
    expect(gainOf(0)).toBe(1);
  });

  it("carries the timeline over from the playing track and restores untrimmed single playback on exit", async () => {
    await engine.load(1, { autoplay: false });
    el(0).currentTime = 12;
    await engine.enterCompare(A, B, "A", { autoplay: false });
    expect(el(0).currentTime).toBe(12);
    expect(el(1).currentTime).toBe(12);

    engine.selectDeck("B");
    engine.exitCompare();
    const s = engine.getState();
    expect(s.mode).toBe("single");
    expect(s.trackId).toBe(2);
    expect(gainOf(1)).toBe(1);
    expect(el(0).src).toBe(""); // the other voice is released
  });
});

describe("gapless handoff", () => {
  it("starts the preloaded track just before the current one ends", async () => {
    vi.useFakeTimers();
    const changed: (number | null)[] = [];
    engine.on("trackchange", (id) => changed.push(id));

    await engine.load(1, { autoplay: true });
    engine.setNext(2);
    const current = el(0);
    const standby = el(1);
    expect(standby.src).toBe("/api/tracks/2/stream");
    expect(standby.paused).toBe(true);

    current.currentTime = 50;
    vi.advanceTimersByTime(100);
    expect(standby.paused).toBe(true); // still far from the end

    current.currentTime = 99.97; // 30 ms left of 100 s
    vi.advanceTimersByTime(50);
    expect(standby.paused).toBe(false);
    expect(changed).toEqual([2]);
    expect(engine.getState().trackId).toBe(2);
    expect(gainOf(1)).toBe(1);
  });

  it("does not cut the finished track's tail when the next preload is queued", async () => {
    vi.useFakeTimers();
    await engine.load(1, { autoplay: true });
    engine.setNext(2);
    el(0).currentTime = 99.97;
    vi.advanceTimersByTime(50);

    engine.setNext(3); // would reuse voice 0, which is still playing its last milliseconds
    expect(el(0).src).toBe("/api/tracks/1/stream");

    el(0).dispatchEvent(new Event("ended"));
    expect(el(0).src).toBe("/api/tracks/3/stream");
  });

  it("swaps to the preloaded element instead of reloading when the user skips ahead", async () => {
    await engine.load(1, { autoplay: false });
    engine.setNext(2);
    await engine.load(2, { autoplay: false });
    expect(FakeAudio.all).toHaveLength(2);
    expect(engine.getState().trackId).toBe(2);
    expect(el(1).src).toBe("/api/tracks/2/stream");
  });

  it("emits ended when there is nothing to hand off to", async () => {
    const ended = vi.fn();
    engine.on("ended", ended);
    await engine.load(1, { autoplay: true });
    el(0).paused = true;
    el(0).ended = true;
    el(0).dispatchEvent(new Event("ended"));
    expect(ended).toHaveBeenCalledWith(1);
    expect(engine.getState().playing).toBe(false);
  });
});
