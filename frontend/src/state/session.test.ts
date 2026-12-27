import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Track } from "../api/types";
import { engine } from "../audio/engine";
import { enrich, useLibrary } from "./library";
import { usePlayer } from "./player";
import { usePreferences } from "./preferences";
import { connectSession, readSession } from "./session";

const song = (id: number) => enrich({ id, file_path: "/" + id + ".flac", duration_sec: 100 } as Track);
const [a, b, c] = [song(1), song(2), song(3)] as const;
const player = usePlayer.getState;
const ids = () => player().queue.map((t) => t.id);
let disconnect: () => void;

beforeEach(() => {
  vi.spyOn(engine, "load").mockResolvedValue();
  vi.spyOn(engine, "setNext").mockImplementation(() => {});
  disconnect = connectSession();
});

afterEach(() => {
  disconnect();
  vi.restoreAllMocks();
  usePlayer.setState(usePlayer.getInitialState());
  useLibrary.setState(useLibrary.getInitialState());
  usePreferences.setState(usePreferences.getInitialState());
  localStorage.clear();
});

it("loads an empty queue paused and refreshes preload on edits without restarting", () => {
  player().enqueue([a, b]);
  expect(engine.load).toHaveBeenCalledWith(a, { autoplay: false, startAt: 0 });
  player().enqueue([c], true);
  expect(ids()).toEqual([1, 3, 2]);
  expect(engine.setNext).toHaveBeenLastCalledWith(c);
  player().moveUpcoming(1, 2);
  expect(engine.setNext).toHaveBeenLastCalledWith(b);
  player().removeUpcoming(1);
  player().removeUpcoming(0);
  player().moveUpcoming(1, 0);
  expect(ids()).toEqual([1, 3]);
  player().clearUpcoming();
  expect(ids()).toEqual([1]);
  expect(engine.setNext).toHaveBeenLastCalledWith(null);
  expect(engine.load).toHaveBeenCalledTimes(1);
});

it("keeps duplicate occurrences distinct through shuffle, edits and restoration", () => {
  player().playTracks([a, b, a], 2);
  player().toggleShuffle();
  player().enqueue([c], true);
  const session = readSession([a, b, c])!;
  expect(session.shuffle).toBe(true);
  expect(session.ordered[2]).toBe(session.queue[0]);
  player().removeUpcoming(1);
  player().toggleShuffle();
  expect(ids()).toEqual([1, 2, 1]);
  expect(player().index).toBe(2);
});

it("restores paused after scanning, preserving time and the queue through ID changes", () => {
  player().playTracks([a, b, c], 1);
  player().cycleRepeat();
  vi.spyOn(engine, "getState").mockReturnValue({ ...engine.getState(), trackId: 2 });
  vi.spyOn(engine, "getCurrentTime").mockReturnValue(42.5);
  window.dispatchEvent(new Event("pagehide"));
  expect(readSession([a, c])).toMatchObject({ index: 1, seconds: 0 });
  disconnect();
  usePlayer.setState(usePlayer.getInitialState());
  disconnect = connectSession();
  useLibrary.setState({ catalog: [{ ...b, id: 7 }, c] });
  expect(engine.load).toHaveBeenLastCalledWith({ ...b, id: 7 }, { autoplay: false, startAt: 42.5 });
  expect(player().repeat).toBe("all");
  expect(ids()).toEqual([7, 3]);
  expect(readSession([b, c])).toMatchObject({ index: 0, seconds: 42.5 });
  expect(engine.setNext).toHaveBeenLastCalledWith(c);
});

it("leaves the queue empty when restoration is disabled", () => {
  player().playTracks([a], 0);
  disconnect();
  usePlayer.setState(usePlayer.getInitialState());
  usePreferences.setState({ restoreSession: false });
  disconnect = connectSession();
  useLibrary.setState({ catalog: [a] });
  expect(player().nowPlaying).toBeNull();
  expect(engine.load).toHaveBeenCalledTimes(1);
});

it("never replaces user playback when a scan completes", () => {
  player().playTracks([a], 0);
  useLibrary.setState({ catalog: [a, b] });
  expect(engine.load).toHaveBeenCalledTimes(1);
});
