import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../api/client";
import type { LyricsBody, Track } from "../api/types";
import { engine } from "../audio/engine";
import { offsetMs, shiftLyrics, stampLine } from "../lib/lyrics";
import { enrich, useLibrary } from "../state/library";
import { usePlayer } from "../state/player";
import { useUi } from "../state/ui";
import { BatchEditModal } from "./BatchEditModal";
import { NowPlaying } from "./NowPlaying";
import { PlaybackControls } from "./Transport";

const track = { id: 97, title: "Original", artist: null, album_id: null, file_path: "/song.flac" } as Track;
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const click = (label: string) => act(async () => {
  [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(label))!.click();
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(host);
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  useUi.setState(useUi.getInitialState());
  usePlayer.setState(usePlayer.getInitialState());
  useLibrary.setState(useLibrary.getInitialState());
});

it("stamps successive lines at the playhead, keeping the effective time after a shift", () => {
  const text = shiftLyrics("[ar:Band]\nOne\n\n[00:04]Two", -100);
  expect(offsetMs(text)).toBe(100);
  const first = stampLine(text, 0, 59.9)!;
  expect(first.text).toContain("[01:00.000]One");
  const next = stampLine(first.text, first.cursor, 62)!;
  expect(next.text).toContain("[01:02.100]Two");
  expect(shiftLyrics(next.text, 100)).toBe("[ar:Band]\n[01:00.000]One\n\n[01:02.100]Two");
});

it("previews imported lyrics, requires confirmation, then restores the prior text into the editor", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const plain = (text: string): LyricsBody => ({ kind: "plain", text, lines: [{ time_s: null, text }] });
  const original = { track_id: track.id, writable: true, container: "flac", lyrics: plain("Original lyrics") };
  vi.spyOn(api, "lyrics").mockResolvedValue(original);
  vi.spyOn(api, "previewLyrics").mockResolvedValue(plain("Imported"));
  const save = vi.spyOn(api, "saveLyrics").mockResolvedValue({ ...original, lyrics: plain("Imported") });
  usePlayer.setState({ nowPlaying: track });
  useUi.getState().setNowPlayingOpen(true);
  await act(async () => root.render(<NowPlaying />));
  await click("Edit lyrics");
  const input = host.querySelector('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [{ size: 8, text: async () => "Imported" }] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await click("Preview");
  expect(api.previewLyrics).toHaveBeenCalledWith("Imported");
  await click("Save to file");
  expect(save).not.toHaveBeenCalled();
  await click("Replace lyrics");
  expect(save).toHaveBeenCalledWith(track.id, "Imported", "Original lyrics");
  await click("Edit lyrics");
  await click("Restore previous");
  expect(host.querySelector("textarea")!.value).toBe("Original lyrics");
  expect(save).toHaveBeenCalledTimes(1);
});

it("fills only missing tags and waits for review before writing", async () => {
  useLibrary.setState({ catalog: [enrich(track)] });
  useUi.setState({ selection: new Set([track.id]), batchOpen: true });
  vi.spyOn(api, "lookupMetadata").mockResolvedValue([
    { title: "Suggestion", artist: "First", genre: "Pop" }, { title: "Alternate", artist: "Recovered", date: "bad" },
  ]);
  const save = vi.spyOn(api, "batchTags").mockResolvedValue({ updated: 0, failed: 0, results: [] });
  await act(async () => root.render(<BatchEditModal />));
  await click("Match library audio");
  await click("First");
  expect(host.querySelector<HTMLInputElement>("#tag-genre")!.value).toBe("Pop");
  await click("Recovered");
  expect(save).not.toHaveBeenCalled();
  expect(host.querySelector<HTMLInputElement>("#tag-title")!.value).toBe("Original");
  await click("Save");
  expect(save).toHaveBeenCalledWith([track.id], { artist: "Recovered" });
});

it("draws actual peaks after loading and preserves keyboard seeking", async () => {
  vi.useFakeTimers();
  const state = { ...engine.getState(), trackId: track.id, duration: 100 };
  vi.spyOn(engine, "getState").mockReturnValue(state);
  vi.spyOn(api, "waveform").mockResolvedValue([0, 255, 64]);
  const seek = vi.fn();
  usePlayer.setState({ nowPlaying: track, seek });
  await act(async () => root.render(<PlaybackControls />));
  const bar = host.querySelector('[aria-label="Playback position"]')!;
  expect(bar.querySelector("svg")).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(bar.querySelector("path")?.getAttribute("d")).toContain("M1.5 0v20");
  await act(async () => { bar.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(seek).toHaveBeenCalledWith(5);
});
