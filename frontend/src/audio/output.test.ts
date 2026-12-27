import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { Track } from "../api/types";
import type { AudioStatus } from "./output";

const song = (id: number) => ({ id, file_path: "/" + id + ".flac", duration_sec: 60 } as Track);
const invoke = vi.fn().mockResolvedValue(undefined);
let engine: typeof import("./engine").engine;
let output: typeof import("./output");
let player: typeof import("../state/player").usePlayer;
let disconnect: (() => void) | undefined;
const commands = () => invoke.mock.calls.map(([, args]) => JSON.parse(args.request));
const last = () => commands().at(-1);
const status = (generation: number, change: Partial<AudioStatus> = {}) =>
  window.dispatchEvent(new CustomEvent("studio-audio", { detail: {
    generation, id: 1, started: true, duration: 60, position: 4, device: "Test DAC", rate: 44100, exact: false, ...change,
  } }));

beforeAll(async () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  ({ engine } = await import("./engine"));
  ({ usePlayer: player } = await import("../state/player"));
  output = await import("./output");
  disconnect = engine.connect();
});
afterEach(() => {
  engine.pause();
  player.setState(player.getInitialState());
  player.getState().setVolume(0.8);
  output.useOutput.setState(output.useOutput.getInitialState());
  localStorage.clear();
  invoke.mockClear();
});
afterAll(() => {
  disconnect?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("preloads edited queues and advances once per native boundary, including repeat one", () => {
  const start = vi.fn();
  const off = engine.on("started", start);
  try {
    player.getState().playTracks([song(1), song(2), song(3)], 0);
    const [first, preload] = commands();
    expect(first).toMatchObject({ action: "start", track: { id: 1, path: "/1.flac" } });
    expect(preload).toMatchObject({ action: "next", next: { id: 2 } });
    const token = first.generation;
    status(token);
    player.getState().moveUpcoming(2, 1);
    expect(last()).toMatchObject({ action: "next", next: { id: 3 } });
    status(token, { changed: true, id: 3, position: 0 });
    expect(player.getState().index).toBe(1);
    expect(last().next.id).toBe(2);
    player.getState().cycleRepeat();
    player.getState().cycleRepeat();
    expect(last().next.id).toBe(3);
    status(token, { changed: true, id: 3, position: 0 });
    expect(player.getState().index).toBe(1);
    expect(start.mock.calls).toEqual([[1], [3], [3]]);
    expect(commands().filter((c) => c.action === "start")).toHaveLength(1);
  } finally {
    off();
  }
});

it("ignores old callbacks after seeking or pausing and keeps the next song on resume", () => {
  player.getState().playTracks([song(1), song(2)], 0);
  const token = last().generation;
  status(token);
  engine.seek(31);
  expect(last()).toMatchObject({ action: "seek", position: 31, next: { id: 2 } });
  const seekToken = last().generation;
  status(token, { ended: true });
  expect(engine.getCurrentTime()).toBe(31);
  status(seekToken, { position: 31 });
  engine.pause();
  expect(last().action).toBe("stop");
  status(seekToken, { changed: true, id: 2 });
  expect(engine.getState()).toMatchObject({ playing: false, trackId: 1 });
  player.getState().togglePlay();
  expect(last()).toMatchObject({ action: "start", next: { id: 2 } });
  expect(last().position).toBeCloseTo(31, 0);
  status(last().generation, { ended: true });
  expect(last().track.id).toBe(2);
});

it("never raises volume or silently changes outputs when bit-perfect playback is unavailable", () => {
  const settings = { uid: "usb", mode: "exact", matchRate: false } as const;
  output.saveOutput(settings);
  player.getState().playTracks([song(1)], 0);
  expect(invoke).not.toHaveBeenCalled();
  expect(engine.getState().error).toContain("100%");
  player.getState().setVolume(1);
  player.getState().togglePlay();
  expect(last()).toMatchObject({ action: "start", settings, gain: 1 });
  status(last().generation, { error: "DAC disconnected" });
  expect(output.useOutput.getState().active).toBeNull();
  expect(engine.getState()).toMatchObject({ error: "DAC disconnected", playing: false });
  player.getState().togglePlay();
  status(last().generation, { exact: true });
  expect(output.useOutput.getState().active?.exact).toBe(true);
  player.getState().setVolume(0.5);
  expect(last().action).toBe("stop");
  expect(output.useOutput.getState().active).toBeNull();
});

it("keeps Mac output volume independent from player gain in Exclusive mode", () => {
  output.saveOutput({ uid: "", mode: "exclusive", matchRate: false });
  player.getState().setVolume(0.5);
  player.getState().playTracks([song(1)], 0);
  const token = last().generation;
  status(token, { deviceVolume: 0.25 });
  engine.setDeviceVolume(1);
  expect(last()).toEqual({ action: "deviceVolume", generation: token, level: 1 });
  status(token, { deviceVolume: 1 });
  expect(player.getState().volume).toBe(0.5);
  player.getState().setVolume(0.25);
  expect(last()).toEqual({ action: "volume", generation: token, gain: 0.0625 });
  expect(output.useOutput.getState().active?.deviceVolume).toBe(1);
  status(token, { deviceVolume: 0 });
  player.getState().setVolume(1);
  expect(last().gain).toBe(1);
  expect(output.useOutput.getState().active?.deviceVolume).toBe(0);
  const count = commands().length;
  engine.setDeviceVolume(2);
  status(token, { deviceVolume: null });
  engine.setDeviceVolume(1);
  expect(commands()).toHaveLength(count);
});

it("keeps restored sessions silent and releases the output before changing devices", () => {
  const queue = [song(1)];
  player.getState().restore({ queue, ordered: queue, index: 0, repeat: "off", shuffle: false, seconds: 7 });
  expect(invoke).not.toHaveBeenCalled();
  player.getState().togglePlay();
  expect(last().position).toBe(7);
  output.saveOutput({ uid: "usb", mode: "exclusive", matchRate: true });
  expect(last().action).toBe("stop");
  expect(engine.getState().playing).toBe(false);
});

it("lists DACs by name, remembers their UID and locks rate matching in bit-perfect mode", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { Settings } = await import("../components/Settings");
  const host = document.createElement("div");
  const root = createRoot(host);
  const dialog = HTMLDialogElement.prototype;
  Object.assign(dialog, { showModal: vi.fn(), close: vi.fn() });
  try {
    await act(async () => root.render(createElement(Settings)));
    expect(last().action).toBe("devices");
    await act(async () => {
      const devices = [{ uid: "usb", name: "Test DAC", rate: 96000 }];
      window.dispatchEvent(new CustomEvent("studio-audio", { detail: { devices } }));
    });
    const [device, mode] = host.querySelectorAll("select");
    const match = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(device!.textContent).toContain("Test DAC · 96kHz");
    const select = (el: HTMLSelectElement, value: string) => act(async () => {
      el.value = value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await select(device!, "usb");
    await select(mode!, "exact");
    expect(JSON.parse(localStorage.getItem("lossless-studio.output.v1")!)).toMatchObject({ uid: "usb", mode: "exact" });
    expect(match.disabled).toBe(true);
    expect(match.checked).toBe(true);
    await select(mode!, "shared");
    expect(match.disabled).toBe(false);
    expect(match.checked).toBe(false);
    await select(mode!, "exact");
    await act(async () => {
      player.getState().setVolume(1);
      player.getState().playTracks([song(1)], 0);
      status(last().generation, { error: "Output volume is muted or adjusted." });
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("volume");
    const switchMode = [...host.querySelectorAll("button")].find((b) => b.textContent === "Use Exclusive with rate matching");
    await act(async () => switchMode!.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(output.useOutput.getState().settings).toEqual({ uid: "usb", mode: "exclusive", matchRate: true });
    expect(engine.getState().playing).toBe(false);
    const deviceSlider = () => host.querySelector('[aria-label="Mac output volume"]');
    expect(deviceSlider()).toBeNull();
    await act(async () => {
      player.getState().togglePlay();
      status(last().generation, { deviceVolume: 0.3 });
    });
    expect(deviceSlider()?.getAttribute("aria-valuenow")).toBe("0.3");
    await act(async () => {
      deviceSlider()!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(last()).toMatchObject({ action: "deviceVolume", level: 1 });
    await act(async () => status(last().generation, { deviceVolume: null }));
    expect(deviceSlider()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(dialog, "showModal");
    Reflect.deleteProperty(dialog, "close");
  }
});
