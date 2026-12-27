/**
 * macOS single-track playback uses Core Audio with a predecoded successor.
 * Web playback and loudness-matched A/B use two HTTP media elements.
 */
import type { Track } from "../api/types";
import { audioCommand, connectOutput, hasCoreAudio, useOutput, type AudioStatus } from "./output";
import { streamUrl } from "../api/client";
import { type Deck, dbToLinear, matchLoudness, volumeToGain } from "../lib/loudness";

export interface TrackRef {
  id: number;
  /** Integrated LUFS from the analysis report, if known. */
  lufs: number | null;
}

export interface EngineState {
  mode: "single" | "compare";
  /** The track currently audible. */
  trackId: number | null;
  playing: boolean;
  buffering: boolean;
  duration: number;
  error: string | null;
  activeDeck: Deck;
  deckTrackIds: Record<Deck, number | null>;
  /** Loudness trim applied to each deck, in dB (<= 0). */
  trimDb: Record<Deck, number>;
  /** False when a deck has no Integrated LUFS, so no matching was applied. */
  matched: boolean;
}

type EngineEvent = "trackchange" | "ended" | "started";
type Listener = (trackId: number | null) => void;

interface Voice {
  el: HTMLAudioElement;
  gain: GainNode | null;
  level: number;
  fade: ReturnType<typeof setInterval> | null;
  trackId: number | null;
  failed: boolean;
  /** Still playing the tail of a finished handoff; cannot be reused until it ends. */
  draining: boolean;
  /** Automatic reloads after a network error since the last successful playback. */
  retries: number;
}

const GAIN_TIME_CONSTANT_S = 0.006;
/** Volume changes: ~45 ms to settle, short enough to feel instant, long enough to never click. */
const VOLUME_TIME_CONSTANT_S = 0.015;
/** Seeks: fade out this fast, wait SEEK_DUCK_MS (4 time constants, under 2 % level), then jump. */
const SEEK_DUCK_TIME_CONSTANT_S = 0.004;
const SEEK_DUCK_MS = 16;
/** Check for a playable stream even if the element never reports `seeked`. */
const SEEK_RESTORE_FALLBACK_MS = 600;

/**
 * Glide `param` to `target` from wherever it is now. Cancelling alone can snap the parameter back
 * to an older scheduled value (a click), so the current value is re-anchored first.
 */
function rampTo(param: AudioParam, target: number, now: number, timeConstant: number): void {
  const current = param.value;
  param.cancelScheduledValues(now);
  param.setValueAtTime(current, now);
  param.setTargetAtTime(target, now, timeConstant);
}
const HANDOFF_LEAD_S = 0.04;
const TICK_MS = 25;
const DRIFT_CHECK_EVERY_TICKS = 8;
const DRIFT_LIMIT_S = 0.03;
const READY_TIMEOUT_MS = 10_000;

const INITIAL: EngineState = {
  mode: "single",
  trackId: null,
  playing: false,
  buffering: false,
  duration: 0,
  error: null,
  activeDeck: "A",
  deckTrackIds: { A: null, B: null },
  trimDb: { A: 0, B: 0 },
  matched: false,
};

export function describeMediaError(el: HTMLMediaElement): string {
  switch (el.error?.code) {
    case MediaError.MEDIA_ERR_NETWORK:
      return "The stream was interrupted. Check that the backend is running.";
    case MediaError.MEDIA_ERR_DECODE:
      return "This file could not be decoded.";
    case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
      return "This browser cannot play this file. FLAC and WAV play in Chrome, Firefox and Safari; ALAC needs Safari.";
    default:
      return "Playback failed.";
  }
}

export class AudioEngine {
  private file: { id: number; path: string } | null = null;
  private nextFile: { id: number; path: string } | undefined;
  private position = 0;
  private measuredAt = 0;
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private voices: Voice[] = [];
  private active = 0;
  private deckVoice: Record<Deck, number> = { A: 0, B: 1 };
  private queuedNext: number | null | undefined;
  private volume = 1;
  private token = 0;
  private ticks = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private state: EngineState = INITIAL;
  private listeners = new Set<() => void>();
  private handlers: Record<EngineEvent, Set<Listener>> = { trackchange: new Set(), ended: new Set(), started: new Set() };
  private pendingStart = false;
  private seekListeners = new Set<(seconds: number) => void>();
  /** Where a requested seek is going; reported as the playhead until the element confirms it. */
  private seekTarget: number | null = null;
  /** True while the master gain is faded out for a seek. */
  private ducked = false;
  private seekTimer: ReturnType<typeof setTimeout> | null = null;
  private seekFallback: ReturnType<typeof setTimeout> | null = null;

  // -- observable state -----------------------------------------------------

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getState = (): EngineState => this.state;

  on(event: EngineEvent, fn: Listener): () => void {
    this.handlers[event].add(fn);
    return () => this.handlers[event].delete(fn);
  }

  /**
   * Called with the new playhead as soon as a seek is requested, and again when an element
   * finishes seeking, so time-synced UI (lyrics, progress) never waits for the next frame.
   */
  onSeek(fn: (seconds: number) => void): () => void {
    this.seekListeners.add(fn);
    return () => this.seekListeners.delete(fn);
  }

  private notifySeek(seconds: number): void {
    for (const fn of this.seekListeners) fn(seconds);
  }

  private emit(event: EngineEvent, trackId: number | null): void {
    for (const fn of this.handlers[event]) fn(trackId);
  }

  private set(patch: Partial<EngineState>): void {
    const next = { ...this.state, ...patch };
    const changed = (Object.keys(patch) as (keyof EngineState)[]).some((k) => !Object.is(this.state[k], next[k]));
    if (!changed) return;
    this.state = next;
    for (const fn of this.listeners) fn();
  }

  /** Playhead of the audible track, in seconds. Cheap enough to call every frame. */
  getCurrentTime(): number {
    if (this.file) {
      const elapsed = this.state.playing && !this.state.buffering ? (performance.now() - this.measuredAt) / 1000 : 0;
      return Math.min(this.state.duration || Infinity, this.position + elapsed);
    }
    // WebKit keeps reporting the old position until `seeked`, so report the target meanwhile.
    return this.seekTarget ?? this.audible()?.el.currentTime ?? 0;
  }

  // -- Core Audio ----------------------------------------------------------

  connect = () => connectOutput((status) => this.receive(status), () => {
    if (!this.file) return;
    this.pause();
    this.set({ error: null });
  });

  private command(action: string, args: object = {}) {
    const generation = this.token;
    void audioCommand(action, { generation, ...args }).catch((err) => {
      if (generation === this.token) this.set({ playing: false, buffering: false, error: "Core Audio failed. " + String(err) });
    });
  }

  private startFile(action: "start" | "seek" = "start") {
    const { settings } = useOutput.getState();
    if (settings.mode === "exact" && this.volume !== 1) {
      this.set({ error: "Bit-perfect playback requires 100% player volume.", playing: false, buffering: false });
      return;
    }
    this.token++;
    this.set({ playing: true, buffering: true, error: null });
    this.command(action, {
      track: this.file, next: this.nextFile, position: this.position, gain: volumeToGain(this.volume), settings,
    });
  }

  private receive(status: AudioStatus) {
    if (!this.file || this.token !== status.generation) return;
    if (status.error) {
      this.position = this.getCurrentTime();
      useOutput.setState({ active: null });
      this.set({ playing: false, buffering: false, error: status.error });
      return;
    }
    if (status.changed) {
      if (status.id !== this.nextFile?.id) {
        // A queue edit crossed the hardware boundary. Reconcile with the edited queue.
        this.pause();
        this.emit("ended", this.file.id);
        return;
      }
      this.file = this.nextFile;
      this.nextFile = undefined;
      this.pendingStart = true;
    }
    const { id, duration, position, started, ended, device, deviceVolume, rate, exact } = status;
    this.position = position;
    this.measuredAt = performance.now();
    const active = useOutput.getState().active;
    if (ended) useOutput.setState({ active: null });
    else if (started && (active?.device !== device || active.rate !== rate || active.exact !== exact ||
        active.deviceVolume !== deviceVolume))
      useOutput.setState({ active: { device, deviceVolume, rate, exact } });
    this.set({ trackId: id, duration, playing: !ended, buffering: !started && !ended });
    if (status.changed) {
      this.emit("trackchange", id);
      this.notifySeek(position);
    }
    if (started && this.pendingStart) {
      this.pendingStart = false;
      this.emit("started", id);
    }
    if (ended) {
      this.pendingStart = true;
      this.emit("ended", id);
    }
  }

  // -- setup ----------------------------------------------------------------

  private preparePlayback(): void {
    if (!this.voices.length) {
      // Keep the Mac webview's media decoder connected directly to the output across
      // seeks and fullscreen transitions, without a second Web Audio rendering clock.
      const native = location.protocol === "tauri:" || ("__TAURI_INTERNALS__" in window && navigator.platform.startsWith("Mac"));
      if (!native) {
        const ctx = new AudioContext({ latencyHint: "playback" });
        const master = ctx.createGain();
        master.gain.setValueAtTime(volumeToGain(this.volume), ctx.currentTime);
        master.connect(ctx.destination);
        this.ctx = ctx;
        this.master = master;
      }
      this.voices = [0, 1].map((i) => this.createVoice(i));
    }
    void this.ctx?.resume();
  }

  private createVoice(index: number): Voice {
    const el = new Audio();
    el.crossOrigin = "anonymous";
    el.preload = "auto";
    let gain = null;
    if (this.ctx && this.master) {
      gain = this.ctx.createGain();
      gain.gain.setValueAtTime(0, this.ctx.currentTime);
      this.ctx.createMediaElementSource(el).connect(gain).connect(this.master);
    } else {
      el.volume = 0;
    }
    const voice: Voice = { el, gain, level: 0, fade: null, trackId: null, failed: false, draining: false, retries: 0 };
    el.addEventListener("playing", () => {
      voice.retries = 0;
      // A resume, seek or recovery can fire playing again for the same listen.
      if (this.pendingStart && this.state.mode === "single" && this.isAudible(index) && !el.paused) {
        this.pendingStart = false;
        this.emit("started", voice.trackId);
      }
    });
    el.addEventListener("seeked", () => this.onSeeked(index));

    el.addEventListener("ended", () => this.onEnded(index));
    el.addEventListener("error", () => this.onError(index));
    el.addEventListener("waiting", () => this.isAudible(index) && this.set({ buffering: true }));
    for (const type of ["playing", "canplay"] as const) {
      el.addEventListener(type, () => {
        if (!this.isAudible(index)) return;
        this.set({ buffering: false });
        if (this.seekTarget !== null) this.onSeeked(index);
      });
    }
    el.addEventListener("durationchange", () => {
      if (this.isAudible(index) && Number.isFinite(el.duration)) this.set({ duration: el.duration });
    });
    // Follows pauses that did not come from us (media keys, OS controls).
    el.addEventListener("pause", () => this.isAudible(index) && this.syncPlaying());
    el.addEventListener("play", () => this.isAudible(index) && this.syncPlaying());
    return voice;
  }

  // -- voice helpers --------------------------------------------------------

  private audibleIndex(): number {
    return this.state.mode === "compare" ? this.deckVoice[this.state.activeDeck] : this.active;
  }

  private audible(): Voice | undefined {
    return this.voices[this.audibleIndex()];
  }

  private isAudible(index: number): boolean {
    return this.voices.length > 0 && index === this.audibleIndex();
  }

  private syncPlaying(): void {
    const v = this.audible();
    this.set({ playing: !!v && !v.el.paused && !v.el.ended });
    this.updateTimer();
  }

  private updateTimer(): void {
    const need = this.state.playing;
    if (need && this.timer === null) this.timer = setInterval(() => this.tick(), TICK_MS);
    else if (!need && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private setGain(voice: Voice, target: number, immediate: boolean): void {
    if (!voice.gain) {
      voice.level = target;
      this.setNativeVolume(voice, immediate ? 0 : GAIN_TIME_CONSTANT_S);
      return;
    }
    const param = voice.gain.gain;
    const now = this.ctx?.currentTime ?? 0;
    if (immediate) {
      param.cancelScheduledValues(now);
      param.setValueAtTime(target, now);
    } else rampTo(param, target, now, GAIN_TIME_CONSTANT_S);
  }

  private setNativeVolume(voice: Voice, timeConstant: number): void {
    if (voice.fade !== null) clearInterval(voice.fade);
    voice.fade = null;
    const target = this.ducked ? 0 : volumeToGain(this.volume) * voice.level;
    const from = voice.el.volume;
    if (!timeConstant || voice.el.paused || from === target) {
      voice.el.volume = target;
      return;
    }
    const start = performance.now();
    voice.fade = setInterval(() => {
      const elapsed = (performance.now() - start) / (timeConstant * 1000);
      if (elapsed >= 4) {
        clearInterval(voice.fade!);
        voice.fade = null;
        voice.el.volume = target;
      } else {
        voice.el.volume = target + (from - target) * Math.exp(-elapsed);
      }
    }, 4);
  }

  private updateVolume(timeConstant: number): void {
    if (this.ctx && this.master) {
      rampTo(this.master.gain, this.ducked ? 0 : volumeToGain(this.volume), this.ctx.currentTime, timeConstant);
    } else {
      for (const voice of this.voices) this.setNativeVolume(voice, timeConstant);
    }
  }

  private assign(voice: Voice, trackId: number): void {
    voice.trackId = trackId;
    voice.failed = false;
    voice.draining = false;
    voice.retries = 0;
    voice.el.src = streamUrl(trackId);
  }

  /** Stop a voice and drop its source so it can be reused. */
  private release(voice: Voice): void {
    voice.el.pause();
    this.setGain(voice, 0, true);
    voice.trackId = null;
    voice.failed = false;
    voice.draining = false;
    voice.el.removeAttribute("src");
    voice.el.load();
  }

  private friendlyPlayError(err: unknown): string {
    if (err instanceof DOMException && err.name === "NotAllowedError") {
      return "The browser blocked playback. Press play again.";
    }
    const v = this.audible();
    return v?.el.error ? describeMediaError(v.el) : "Playback failed.";
  }

  // -- single-track playback -----------------------------------------------

  /** Make `trackId` the audible track, optionally starting it at `startAt` seconds. */
  async load(track: number | Track, opts: { autoplay?: boolean; startAt?: number } = {}): Promise<void> {
    const trackId = typeof track === "number" ? track : track.id;
    if (hasCoreAudio && typeof track !== "number") {
      if (this.file) this.pause();
      this.token++;
      this.cancelSeek();
      for (const voice of this.voices) this.release(voice);
      this.file = { id: track.id, path: track.file_path };
      this.nextFile = undefined;
      this.pendingStart = true;
      this.position = opts.startAt ?? 0;
      this.set({ ...INITIAL, trackId, duration: track.duration_sec ?? 0 });
      this.updateTimer();
      if (opts.autoplay ?? true) this.startFile();
      return;
    }
    this.preparePlayback();
    this.token++;
    this.cancelSeek();
    if (this.state.mode === "compare") this.leaveCompare();

    const standby = 1 - this.active;
    const preloaded = this.voices[standby]!.trackId === trackId && !this.voices[standby]!.failed;
    if (preloaded) {
      // The next track is already buffered: swap instead of reloading.
      this.release(this.voices[this.active]!);
      this.active = standby;
    } else {
      this.release(this.voices[standby]!);
    }
    const voice = this.voices[this.active]!;
    if (voice.trackId !== trackId) this.assign(voice, trackId);
    voice.draining = false;
    this.queuedNext = undefined;
    this.setGain(voice, 1, true);
    this.pendingStart = true;
    const start = opts.startAt ?? 0;
    if (start > 0 && voice.el.readyState === 0) {
      // Some WebKit versions drop seeks made before the stream metadata arrives.
      const token = this.token;
      this.seekTarget = start;
      voice.el.addEventListener("loadedmetadata", () => {
        if (this.token === token && this.seekTarget === start) this.applySeek(start);
      }, { once: true });
    } else {
      voice.el.currentTime = start;
    }
    this.set({
      mode: "single",
      trackId,
      error: null,
      buffering: true,
      duration: Number.isFinite(voice.el.duration) ? voice.el.duration : 0,
      playing: false,
    });
    if (opts.autoplay ?? true) await this.play();
  }

  /** Preload the track that should follow the current one, or `null` for none. */
  setNext(track: number | Track | null): void {
    const trackId = typeof track === "number" ? track : track?.id ?? null;
    if (this.file) {
      const next = track && typeof track !== "number" ? { id: track.id, path: track.file_path } : undefined;
      if (next?.id === this.nextFile?.id && next?.path === this.nextFile?.path) return;
      this.nextFile = next;
      if (this.state.playing) this.command("next", { next: this.nextFile });
      return;
    }
    if (this.voices.length === 0 || this.state.mode !== "single") return;
    const standby = this.voices[1 - this.active]!;
    if (standby.draining) {
      this.queuedNext = trackId; // applied when the old track finishes
      return;
    }
    this.applyNext(standby, trackId);
  }

  private applyNext(standby: Voice, trackId: number | null): void {
    if (trackId === null) {
      if (standby.trackId !== null) this.release(standby);
    } else if (standby.trackId !== trackId) {
      this.setGain(standby, 0, true);
      this.assign(standby, trackId);
    }
  }

  async play(): Promise<void> {
    if (this.file) {
      if (!this.state.playing) this.startFile();
      return;
    }
    this.preparePlayback();
    try {
      if (this.state.mode === "single") {
        const v = this.audible();
        if (!v || v.trackId === null) return;
        if (v.el.ended) v.el.currentTime = 0;
        await v.el.play();
      } else {
        const [a, b] = [this.voices[this.deckVoice.A]!, this.voices[this.deckVoice.B]!];
        if (a.el.ended || b.el.ended) a.el.currentTime = b.el.currentTime = 0;
        await Promise.all([a.el.play(), b.el.play()]);
        this.alignInactive();
      }
      this.set({ error: null });
    } catch (err) {
      // A newer load() aborts this play(); that is not an error.
      if (err instanceof DOMException && err.name === "AbortError") return;
      this.set({ error: this.friendlyPlayError(err) });
    }
    this.syncPlaying();
  }

  pause(): void {
    if (this.file) {
      if (!this.state.playing) return;
      this.position = this.getCurrentTime();
      this.token++;
      this.command("stop");
      useOutput.setState({ active: null });
      this.set({ playing: false, buffering: false });
      return;
    }
    for (const v of this.voices) if (!v.el.paused && !v.draining) v.el.pause();
    this.syncPlaying();
  }

  /**
   * Jump to `seconds`. Fade out for SEEK_DUCK_MS first and fade back in only
   * when the new position is playable.
   * Seeks that arrive during the fade are merged: only the latest position is applied.
   */
  seek(seconds: number): void {
    const dur = this.state.duration;
    const t = Math.max(0, dur > 0 ? Math.min(seconds, dur) : seconds);
    if (this.file) {
      this.position = t;
      this.measuredAt = performance.now();
      if (this.state.playing) this.startFile("seek");
      this.notifySeek(t);
      return;
    }
    if (this.seekVoices().length === 0) return;
    this.seekTarget = t;
    this.notifySeek(t);
    if (!this.state.playing) {
      // Nothing is audible, so there is nothing to fade.
      this.applySeek(t);
      return;
    }
    if (this.seekTimer !== null) return; // a fade is already running; it will apply `seekTarget`
    if (!this.ducked) {
      this.ducked = true;
      this.updateVolume(SEEK_DUCK_TIME_CONSTANT_S);
    }
    this.seekTimer = setTimeout(() => {
      this.seekTimer = null;
      if (this.seekTarget !== null) this.applySeek(this.seekTarget);
    }, SEEK_DUCK_MS);
  }

  private seekVoices(): Voice[] {
    if (this.state.mode === "compare") return (["A", "B"] as const).map((d) => this.voices[this.deckVoice[d]]!);
    const v = this.audible();
    return v ? [v] : [];
  }

  private applySeek(t: number): void {
    for (const v of this.seekVoices()) {
      if (!v.gain && this.ducked) this.setNativeVolume(v, 0);
      v.el.currentTime = t;
    }
    if (this.seekFallback !== null) clearTimeout(this.seekFallback);
    this.seekFallback = setTimeout(() => this.onSeeked(this.audibleIndex()), SEEK_RESTORE_FALLBACK_MS);
  }

  private onSeeked(index: number): void {
    if (!this.isAudible(index)) return; // only the audible voice decides when sound comes back
    const el = this.voices[index]!.el;
    if (this.seekTimer !== null || el.seeking || (el.readyState < 3 && !el.ended)) return;
    this.finishSeek();
    this.notifySeek(el.currentTime);
  }

  /** Stop reporting the seek target and bring the volume back. */
  private finishSeek(): void {
    if (this.seekTimer !== null) return;
    if (this.seekFallback !== null) clearTimeout(this.seekFallback);
    this.seekFallback = null;
    this.seekTarget = null;
    if (this.ducked) {
      this.ducked = false;
      this.updateVolume(VOLUME_TIME_CONSTANT_S);
    }
  }

  /** Drop any seek in flight (a new track was loaded) and restore the volume at once. */
  private cancelSeek(): void {
    if (this.seekTimer !== null) clearTimeout(this.seekTimer);
    this.seekTimer = null;
    this.finishSeek();
  }

  setDeviceVolume = (level: number) => {
    const { settings, active } = useOutput.getState();
    if (this.file && this.state.playing && settings.mode === "exclusive" && active?.deviceVolume != null &&
        level >= 0 && level <= 1) this.command("deviceVolume", { level });
  };

  setVolume(volume: number): void {
    this.volume = volume;
    if (this.file) {
      if (this.state.playing && useOutput.getState().settings.mode === "exact" && volume !== 1) {
        this.pause();
        this.set({ error: "Bit-perfect playback paused because volume changed." });
        return;
      }
      if (this.state.playing) this.command("volume", { gain: volumeToGain(volume) });
      return;
    }
    // During a seek fade the new volume is applied when the fade ends.
    if (!this.ducked) this.updateVolume(VOLUME_TIME_CONSTANT_S);
  }

  // -- A/B comparison -------------------------------------------------------

  /**
   * Put two tracks on Deck A and Deck B, loudness-matched, and make `active`
   * audible. The shared timeline carries over from whatever is playing.
   */
  async enterCompare(a: TrackRef, b: TrackRef, active: Deck, opts: { autoplay?: boolean } = {}): Promise<void> {
    const wasPlaying = this.state.playing;
    const fileTime = this.file && [a.id, b.id].includes(this.file.id) ? this.getCurrentTime() : null;
    if (this.file) {
      this.pause();
      this.file = null;
      this.nextFile = undefined;
    }
    this.preparePlayback();
    this.cancelSeek();
    const token = ++this.token;
    const current = this.audible();
    const keepsTimeline =
      this.state.mode === "compare" || (current?.trackId != null && (current.trackId === a.id || current.trackId === b.id));
    const position = fileTime ?? (keepsTimeline && current ? current.el.currentTime : 0);

    // Reuse a voice that already holds one of the tracks.
    const holds = (id: number) => this.voices.findIndex((v) => v.trackId === id && !v.failed);
    let ia = holds(a.id);
    let ib = holds(b.id);
    if (ia === -1 && ib === -1) {
      ia = this.active;
      ib = 1 - this.active;
    } else if (ia === -1) ia = 1 - ib;
    else if (ib === -1) ib = 1 - ia;

    const pairs: [Deck, TrackRef, number][] = [
      ["A", a, ia],
      ["B", b, ib],
    ];
    for (const [, ref, index] of pairs) {
      const voice = this.voices[index]!;
      if (voice.trackId !== ref.id || voice.failed) this.assign(voice, ref.id);
      voice.draining = false;
    }
    this.deckVoice = { A: ia, B: ib };
    this.queuedNext = undefined;

    const match = matchLoudness(a.lufs, b.lufs);
    this.pendingStart = false;
    this.set({
      mode: "compare",
      activeDeck: active,
      deckTrackIds: { A: a.id, B: b.id },
      trimDb: match.db,
      matched: match.matched,
      trackId: active === "A" ? a.id : b.id,
      error: null,
      buffering: true,
      playing: false,
    });
    this.applyDeckGains(true);

    const voices = [this.voices[ia]!, this.voices[ib]!];
    const ok = await Promise.all(voices.map((v) => whenReady(v.el)));
    if (token !== this.token) return; // superseded by a newer load/enterCompare
    if (!ok.every(Boolean)) {
      const bad = voices.find((v) => v.el.error);
      this.set({ buffering: false, error: bad ? describeMediaError(bad.el) : "A deck failed to load." });
      return;
    }
    const duration = Math.min(...voices.map((v) => v.el.duration).filter(Number.isFinite));
    const t = Math.min(position, Number.isFinite(duration) ? duration : position);
    for (const v of voices) v.el.currentTime = t;
    this.set({ buffering: false, duration: this.audible()?.el.duration ?? 0 });
    if (opts.autoplay ?? wasPlaying) await this.play();
    else this.syncPlaying();
  }

  /** Switch the audible deck at the current timestamp. */
  selectDeck(deck: Deck): void {
    if (this.state.mode !== "compare" || deck === this.state.activeDeck) return;
    const from = this.voices[this.deckVoice[this.state.activeDeck]]!;
    const to = this.voices[this.deckVoice[deck]]!;
    if (Math.abs(to.el.currentTime - from.el.currentTime) > 0.02) to.el.currentTime = from.el.currentTime;
    this.set({
      activeDeck: deck,
      trackId: this.state.deckTrackIds[deck],
      duration: Number.isFinite(to.el.duration) ? to.el.duration : this.state.duration,
    });
    this.applyDeckGains(false);
    this.syncPlaying();
  }

  /** Leave compare mode, keeping `keep` (default: the audible deck) playing. */
  exitCompare(keep?: Deck, track?: Track): void {
    if (this.state.mode !== "compare") return;
    if (hasCoreAudio && track) {
      void this.load(track, { autoplay: this.state.playing, startAt: this.getCurrentTime() });
      return;
    }
    this.token++;
    this.leaveCompare(keep);
    this.syncPlaying();
  }

  private leaveCompare(keep: Deck = this.state.activeDeck): void {
    const keepIndex = this.deckVoice[keep];
    const other = this.voices[1 - keepIndex]!;
    const kept = this.voices[keepIndex]!;
    this.release(other);
    this.active = keepIndex;
    this.setGain(kept, 1, false); // single mode plays untrimmed
    this.set({
      mode: "single",
      trackId: kept.trackId,
      deckTrackIds: { A: null, B: null },
      trimDb: { A: 0, B: 0 },
      matched: false,
      duration: Number.isFinite(kept.el.duration) ? kept.el.duration : 0,
    });
  }

  private applyDeckGains(immediate: boolean): void {
    for (const deck of ["A", "B"] as const) {
      const open = deck === this.state.activeDeck;
      const target = open ? dbToLinear(this.state.trimDb[deck]) : 0;
      this.setGain(this.voices[this.deckVoice[deck]]!, target, immediate);
    }
  }

  /** Pull the silent deck onto the audible deck's timestamp. */
  private alignInactive(): void {
    if (this.state.mode !== "compare") return;
    const from = this.voices[this.deckVoice[this.state.activeDeck]]!;
    const other = this.voices[this.deckVoice[this.state.activeDeck === "A" ? "B" : "A"]]!;
    if (Math.abs(other.el.currentTime - from.el.currentTime) > DRIFT_LIMIT_S) {
      other.el.currentTime = from.el.currentTime;
    }
  }

  // -- timers and media events ---------------------------------------------

  private tick(): void {
    if (this.seekTarget !== null || this.audible()?.el.seeking) return;
    if (this.state.mode === "compare") {
      if (++this.ticks % DRIFT_CHECK_EVERY_TICKS === 0) this.alignInactive();
      return;
    }
    const current = this.voices[this.active];
    const next = this.voices[1 - this.active];
    if (!current || !next || current.el.paused || next.trackId === null || next.failed || next.draining) return;
    const remaining = current.el.duration - current.el.currentTime;
    if (Number.isFinite(remaining) && remaining <= HANDOFF_LEAD_S && next.el.readyState >= 3) {
      this.handoff(current, next);
    }
  }

  private handoff(from: Voice, to: Voice): void {
    this.pendingStart = true;
    this.active = 1 - this.active;
    from.draining = true;
    to.el.currentTime = 0;
    this.setGain(to, 1, true);
    void to.el.play().catch((err: unknown) => this.set({ error: this.friendlyPlayError(err) }));
    this.queuedNext = undefined;
    this.set({
      trackId: to.trackId,
      duration: Number.isFinite(to.el.duration) ? to.el.duration : 0,
      error: null,
    });
    this.emit("trackchange", to.trackId);
  }

  private onEnded(index: number): void {
    const voice = this.voices[index]!;
    if (voice.draining) {
      // The finished track's tail is done; reuse the voice for the next preload.
      voice.draining = false;
      this.release(voice);
      if (this.queuedNext !== undefined) {
        this.applyNext(voice, this.queuedNext);
        this.queuedNext = undefined;
      }
      return;
    }
    if (!this.isAudible(index)) return;
    if (this.state.mode === "compare") {
      for (const d of ["A", "B"] as const) this.voices[this.deckVoice[d]]!.el.pause();
    }
    this.pendingStart = this.state.mode === "single";
    this.syncPlaying();
    this.emit("ended", this.state.trackId);
  }

  private onError(index: number): void {
    const voice = this.voices[index]!;
    if (!voice.el.getAttribute("src")) return; // emitted by release()
    // A seek opens a new byte-range request; if the connection drops (the dev proxy does
    // this when the previous range request is cancelled), reload and resume once or twice
    // before reporting an error.
    if (voice.el.error?.code === MediaError.MEDIA_ERR_NETWORK && voice.trackId !== null && voice.retries < 2) {
      const retry = ++voice.retries;
      const token = this.token;
      const trackId = voice.trackId;
      const el = voice.el;
      const at = el.currentTime;
      const resume = this.isAudible(index) && this.state.playing;
      const onMeta = () => {
        if (token !== this.token || voice.trackId !== trackId || voice.retries !== retry) return;
        el.currentTime = at;
        if (resume && this.isAudible(index)) void this.play();
      };
      el.addEventListener("loadedmetadata", onMeta, { once: true });
      el.src = streamUrl(trackId);
      return;
    }
    voice.failed = true;
    if (this.isAudible(index) || this.state.mode === "compare") {
      this.set({ error: describeMediaError(voice.el), buffering: false, playing: false });
    }
  }
}

/** Resolves true once `el` can play, false on error or timeout. */
function whenReady(el: HTMLMediaElement): Promise<boolean> {
  if (el.error) return Promise.resolve(false);
  if (el.readyState >= 3) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      el.removeEventListener("canplay", onReady);
      el.removeEventListener("error", onError);
      resolve(ok);
    };
    const onReady = () => done(true);
    const onError = () => done(false);
    const timer = setTimeout(() => done(false), READY_TIMEOUT_MS);
    el.addEventListener("canplay", onReady);
    el.addEventListener("error", onError);
  });
}

export const engine = new AudioEngine();
