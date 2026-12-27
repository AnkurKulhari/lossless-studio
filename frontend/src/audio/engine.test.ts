import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../api/types";
import { usePlayer } from "../state/player";
import { AudioEngine, engine as playerEngine } from "./engine";

class FakeParam {
  value = 0;
  /** Automation calls in order, e.g. "cancel", "set 0.5", "target 0 0.004". */
  calls: string[] = [];
  setValueAtTime(v: number) {
    this.value = v;
    this.calls.push(`set ${v}`);
  }
  setTargetAtTime(v: number, _start: number, tc: number) {
    this.value = v;
    this.calls.push(`target ${v} ${tc}`);
  }
  cancelScheduledValues() {
    this.calls.push("cancel");
  }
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
  volume = 1;
  seeking = false;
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
  it("keeps the remaining deck and queue in sync when the active deck is removed", () => {
    const player = usePlayer.getState();
    const track = (id: number) => ({ id, integrated_lufs: -14 }) as Track;
    player.setDeck("A", track(1));
    player.setDeck("B", track(2));
    player.startCompare("A", false);
    player.setDeck("A", null);
    const { nowPlaying, queue, index } = usePlayer.getState();
    expect(playerEngine.getState()).toMatchObject({ mode: "single", trackId: 2 });
    expect(nowPlaying?.id).toBe(2);
    expect(queue[index]?.id).toBe(2);
  });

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
    vi.useFakeTimers();
    engine.seek(30);
    expect(engine.getCurrentTime()).toBe(30); // reported at once, before the elements move
    vi.advanceTimersByTime(20);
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

it("discards a pending retry when the voice loads another track", async () => {
  await engine.load(1);
  el(0).currentTime = 42;
  Object.assign(el(0), { error: { code: MediaError.MEDIA_ERR_NETWORK } });
  el(0).dispatchEvent(new Event("error"));
  el(0).error = null;
  el(0).pause();
  await engine.load(2, { autoplay: false });
  el(0).dispatchEvent(new Event("loadedmetadata"));
  expect(engine.getCurrentTime()).toBe(0);
  expect(el(0).paused).toBe(true);
});

it("counts actual playback once per load or handoff, ignoring restores, seeks and resumes", async () => {
  vi.useFakeTimers();
  const started = vi.fn();
  engine.on("started", started);
  await engine.load(1, { autoplay: false, startAt: 25 });
  engine.setNext(2);
  expect(started).not.toHaveBeenCalled();
  await engine.play();
  el(0).dispatchEvent(new Event("playing"));
  engine.pause();
  await engine.play();
  el(0).dispatchEvent(new Event("playing"));
  engine.seek(50);
  vi.advanceTimersByTime(50);
  el(0).dispatchEvent(new Event("seeked"));
  el(0).dispatchEvent(new Event("playing"));
  expect(started.mock.calls).toEqual([[1]]);
  el(0).currentTime = 99.97;
  vi.advanceTimersByTime(50);
  el(0).dispatchEvent(new Event("playing"));
  el(1).dispatchEvent(new Event("playing"));
  expect(started.mock.calls).toEqual([[1], [2]]);
  await engine.load(2);
  el(1).dispatchEvent(new Event("playing"));
  expect(started.mock.calls).toEqual([[1], [2], [2]]);
});

describe("gapless handoff", () => {
  it("does not advance the queue during a seek away from the end", async () => {
    vi.useFakeTimers();
    await engine.load(1);
    engine.setNext(2);
    vi.advanceTimersByTime(20);
    el(0).currentTime = 99.98;
    engine.seek(10);
    vi.advanceTimersByTime(25);
    expect(engine.getState().trackId).toBe(1);
    expect(el(0).currentTime).toBe(10);
    expect(el(1).paused).toBe(true);
  });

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

describe("Mac desktop media output", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("location", { protocol: "tauri:" });
    vi.stubGlobal("AudioContext", undefined);
  });

  it("restores the position once metadata arrives without playing or seeking a replacement song", async () => {
    vi.stubGlobal("Audio", class extends FakeAudio { readyState = 0; });
    await engine.load(1, { autoplay: false, startAt: 32 });
    expect(engine.getCurrentTime()).toBe(32);
    expect(el(0).currentTime).toBe(0);
    el(0).readyState = 1;
    el(0).dispatchEvent(new Event("loadedmetadata"));
    expect(el(0)).toMatchObject({ paused: true, currentTime: 32 });
    el(0).readyState = 0;
    await engine.load(2, { autoplay: false, startAt: 15 });
    await engine.load(3, { autoplay: false });
    el(0).dispatchEvent(new Event("loadedmetadata"));
    expect(el(0)).toMatchObject({ paused: true, currentTime: 0 });
  });

  it("keeps a single stream audible across fullscreen and overlapping seeks", async () => {
    engine.setVolume(0.8);
    await engine.load(1);
    engine.setNext(2);
    const active = el(0);
    const src = active.src;
    expect(active.volume).toBeCloseTo(0.64);
    engine.seek(10);
    vi.advanceTimersByTime(20);
    active.seeking = true;
    engine.seek(42);
    vi.advanceTimersByTime(20);
    active.dispatchEvent(new Event("seeked"));
    engine.setVolume(0.5);
    vi.advanceTimersByTime(800);
    expect(active.volume).toBe(0);
    active.seeking = false;
    active.readyState = 2;
    active.dispatchEvent(new Event("seeked"));
    vi.advanceTimersByTime(100);
    expect(active.volume).toBe(0);
    active.readyState = 4;
    active.dispatchEvent(new Event("canplay"));
    vi.advanceTimersByTime(100);
    window.dispatchEvent(new Event("resize"));
    document.dispatchEvent(new Event("fullscreenchange"));
    expect(active).toMatchObject({ src, currentTime: 42, paused: false, volume: 0.25 });
    expect(el(1)).toMatchObject({ paused: true, volume: 0 });
    expect(FakeAudio.all).toHaveLength(2);
  });

  it("applies the volume taper and deck trim without leaving stale fades", async () => {
    engine.setVolume(0.5);
    await engine.enterCompare(A, B, "A", { autoplay: true });
    expect(el(0).volume).toBeCloseTo(0.25 * 10 ** (-6 / 20));
    expect(el(1).volume).toBe(0);
    engine.selectDeck("B");
    vi.advanceTimersByTime(30);
    expect(el(0).volume).toBe(0);
    expect(el(1).volume).toBe(0.25);
    engine.seek(20);
    vi.advanceTimersByTime(20);
    await engine.load(3);
    vi.advanceTimersByTime(800);
    expect(el(0)).toMatchObject({ paused: true, volume: 0 });
    expect(el(1)).toMatchObject({ paused: false, volume: 0.25, currentTime: 0 });
  });
});

/** The master volume node, read through the engine's private state. */
const master = () => (engine as unknown as { master: FakeGain }).master.gain;

describe("click-free volume and seeking", () => {
  it("ramps volume changes instead of stepping the gain", async () => {
    await engine.load(1, { autoplay: true });
    master().calls = [];
    engine.setVolume(0.5);
    expect(master().calls).toEqual(["cancel", expect.stringMatching(/^set /), expect.stringMatching(/^target .* 0\.015$/)]);
  });

  it("fades out before a seek and back in when the element reports seeked", async () => {
    vi.useFakeTimers();
    await engine.load(1, { autoplay: true });
    const before = master().value;
    engine.seek(42);
    expect(master().value).toBe(0); // fading out
    expect(el(0).currentTime).toBe(0); // the jump waits for the fade
    vi.advanceTimersByTime(20);
    expect(el(0).currentTime).toBe(42);
    expect(master().value).toBe(0); // still silent until the element has landed
    el(0).dispatchEvent(new Event("seeked"));
    expect(master().value).toBeCloseTo(before, 6);
  });

  it("merges seeks that arrive during the fade and applies only the last one", async () => {
    vi.useFakeTimers();
    await engine.load(1, { autoplay: true });
    engine.seek(10);
    engine.seek(20);
    engine.seek(30);
    vi.advanceTimersByTime(20);
    expect(el(0).currentTime).toBe(30);
  });

  it("restores the volume even if seeked never arrives", async () => {
    vi.useFakeTimers();
    await engine.load(1, { autoplay: true });
    const before = master().value;
    engine.seek(5);
    vi.advanceTimersByTime(1000);
    expect(master().value).toBeCloseTo(before, 6);
    expect(engine.getCurrentTime()).toBe(5);
  });

  it("applies a volume change made during the fade once the fade ends", async () => {
    vi.useFakeTimers();
    await engine.load(1, { autoplay: true });
    engine.seek(5);
    engine.setVolume(0.25);
    expect(master().value).toBe(0);
    vi.advanceTimersByTime(20);
    el(0).dispatchEvent(new Event("seeked"));
    const restored = master().value;
    expect(restored).toBeGreaterThan(0);
    engine.setVolume(0.25); // already at the 0.25 level, so nothing moves
    expect(master().value).toBe(restored);
  });

  it("seeks a paused track at once, with no fade", async () => {
    await engine.load(1, { autoplay: false });
    const before = master().value;
    engine.seek(12);
    expect(el(0).currentTime).toBe(12);
    expect(master().value).toBe(before);
  });

  it("tells seek listeners the new time when the seek is requested and when it lands", async () => {
    vi.useFakeTimers();
    await engine.load(1, { autoplay: true });
    const heard: number[] = [];
    engine.onSeek((t) => heard.push(t));
    engine.seek(42);
    expect(heard).toEqual([42]);
    vi.advanceTimersByTime(20);
    el(0).dispatchEvent(new Event("seeked"));
    expect(heard).toEqual([42, 42]);
  });
});
