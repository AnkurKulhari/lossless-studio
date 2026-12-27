import { afterEach, expect, it, vi } from "vitest";
import type { Track } from "../api/types";
import { engine } from "../audio/engine";
import { clearHistory, connectHistory, playedTracks, useHistory } from "./history";
import { usePlayer } from "./player";
import { setPreference, usePreferences } from "./preferences";

afterEach(() => {
  vi.restoreAllMocks();
  usePlayer.setState(usePlayer.getInitialState());
  usePreferences.setState(usePreferences.getInitialState());
  useHistory.setState(useHistory.getInitialState());
  localStorage.clear();
});

it("keeps plays across ID changes, respects history opt-out and clears saved counts", () => {
  let started: (id: number) => void;
  const off = vi.fn();
  vi.spyOn(engine, "on").mockImplementation((event, callback) => {
    expect(event).toBe("started");
    started = callback;
    return off;
  });
  const disconnect = connectHistory();
  const a = { id: 1, file_path: "a.flac" } as Track;
  const b = { id: 2, file_path: "b.flac" } as Track;
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  usePlayer.setState({ nowPlaying: a });
  started!(a.id);
  started!(a.id);
  started!(b.id);
  clock.mockReturnValue(200);
  usePlayer.setState({ nowPlaying: b });
  started!(b.id);
  setPreference("recordHistory", false);
  started!(b.id);
  const { plays } = useHistory.getState();
  expect(plays.get(b.file_path)?.count).toBe(1);
  const restored = { ...a, id: 5 };
  expect(playedTracks([restored, b], plays, "recent")).toEqual([b, restored]);
  expect(playedTracks([b, restored], plays, "most")).toEqual([restored, b]);
  expect(localStorage.getItem("lossless-studio.history.v1")).toContain("a.flac");
  clearHistory();
  expect(useHistory.getState().plays.size).toBe(0);
  expect(localStorage.getItem("lossless-studio.history.v1")).toBeNull();
  disconnect();
  expect(off).toHaveBeenCalledOnce();
});
