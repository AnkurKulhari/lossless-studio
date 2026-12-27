import { afterEach, expect, it, vi } from "vitest";
import type { Track } from "../api/types";
import { useCovers } from "../state/covers";
import { usePlayer } from "../state/player";
import { engine } from "./engine";
import { connectMedia } from "./media";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  usePlayer.setState(usePlayer.getInitialState());
  useCovers.setState(useCovers.getInitialState());
});

it("publishes the active song and artwork to macOS and routes media controls until disconnected", () => {
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  const track = { id: 11, title: "Song", artist: "Artist", album: "Album", album_id: 7 } as Track;
  const next = vi.fn(), prev = vi.fn(), seek = vi.fn(), togglePlay = vi.fn();
  usePlayer.setState({ nowPlaying: track, next, prev, seek, togglePlay });
  const state = { ...engine.getState(), trackId: 11, playing: false, duration: 99 };
  vi.spyOn(engine, "getState").mockReturnValue(state);
  vi.spyOn(engine, "getCurrentTime").mockReturnValue(17);
  const send = (action: string, position?: number) =>
    window.dispatchEvent(new CustomEvent("studio-media", { detail: { action, position } }));
  const disconnect = connectMedia()!;
  try {
    expect(invoke).not.toHaveBeenCalled();
    state.playing = true;
    useCovers.getState().setVersion(7, "abc");
    expect(invoke).toHaveBeenCalledWith("update_media", {
      title: "Song", artist: "Artist", album: "Album", albumId: 7, version: "abc",
      playing: true, position: 17, duration: 99, comparing: false,
    });
    useCovers.getState().setVersion(8, "other");
    expect(invoke).toHaveBeenCalledTimes(1);
    useCovers.getState().setVersion(7, "none");
    expect(invoke).toHaveBeenLastCalledWith("update_media", expect.objectContaining({ albumId: null }));
    send("play");
    expect(togglePlay).not.toHaveBeenCalled();
    send("pause");
    send("next");
    send("previous");
    send("seek", 31.5);
    send("seek", NaN);
    expect(togglePlay).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledOnce();
    expect(prev).toHaveBeenCalledOnce();
    expect(seek.mock.calls).toEqual([[31.5]]);
    state.trackId = 12;
    usePlayer.setState({ nowPlaying: { ...track, id: 12, title: "Next" } });
    expect(invoke).toHaveBeenLastCalledWith("update_media", expect.objectContaining({ title: "Next" }));
  } finally {
    disconnect();
  }
  send("next");
  expect(next).toHaveBeenCalledOnce();
});
