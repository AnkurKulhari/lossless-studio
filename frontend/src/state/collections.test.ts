import { afterEach, expect, it, vi } from "vitest";
import type { Track } from "../api/types";
import { parseM3u } from "../lib/m3u";
import { deletePlaylist, moveItem, savePlaylist, smartTracks, toggleFavorite, useCollections } from "./collections";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  useCollections.setState(useCollections.getInitialState());
});

it("persists favorites separately for songs, artists and albums", async () => {
  toggleFavorite("songs", "/a");
  toggleFavorite("artists", "A");
  toggleFavorite("albums", "2");
  toggleFavorite("songs", "/a");
  vi.resetModules();
  const reopened = await import("./collections");
  expect(reopened.useCollections.getState().favorites).toEqual({ songs: [], artists: ["A"], albums: ["2"] });
});

it("preserves repeated songs, rejects duplicate names and edits only the selected playlist", () => {
  const playlists = () => useCollections.getState().playlists;
  expect(savePlaylist({ name: " ", paths: [] })).toBe(false);
  expect(savePlaylist({ name: " Mix ", paths: ["/a", "/b", "/a"] })).toBe(true);
  expect(savePlaylist({ name: "mix", paths: [] })).toBe(false);
  const mix = playlists()[0]!;
  expect(savePlaylist({ name: "Run", paths: moveItem(mix.paths, 1, 0) }, mix)).toBe(true);
  expect(playlists()).toEqual([{ name: "Run", paths: ["/b", "/a", "/a"] }]);
  expect(deletePlaylist(playlists()[0]!)).toBe(true);
  expect(playlists()).toEqual([]);
});

it("leaves the saved playlist unchanged when storage is full", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Quota exceeded"); });
  expect(savePlaylist({ name: "Mix", paths: [] })).toBe(false);
  expect(useCollections.getState().playlists).toHaveLength(0);
});

it("imports local M3U entries in order and skips ambiguous, remote and missing paths", () => {
  const library = ["/A/Mix.flac", "/B/Mix.flac", "/A/été 1.flac"].map((file_path) => ({ file_path }) as Track);
  const text = "\ufeff#EXTM3U\r\n#EXTINF:120,Song\r\n/B/Mix.flac\nfile:///A/%C3%A9t%C3%A9%201.flac\n" +
    "../A/Mix.flac\nMix.flac\nhttps://example.com/Mix.flac\n/no.flac\n/B/Mix.flac\nfile:///bad%ZZ\n";
  expect(parseM3u(text, library)).toEqual({
    paths: ["/B/Mix.flac", "/A/été 1.flac", "/A/Mix.flac", "/B/Mix.flac"], skipped: 4,
  });
});

it("matches smart playlists against all rules and excludes unknown scores and failed tracks", () => {
  const track = { file_path: "a", genre: " Jazz ", dr_score: 9, sample_rate: 96000, status: "ok" } as Track;
  const other = { ...track, file_path: "b" };
  const catalog = [
    track, other, { ...track, dr_score: 8 }, { ...track, dr_score: null }, { ...track, genre: "Rock" },
    { ...track, sample_rate: 44100 }, { ...track, status: "error" as const },
  ];
  const plays = new Map([["a", { count: 2 }], ["b", { count: 1 }]]);
  const rules = { genre: "jazz", minDr: 9, sampleRate: 96000, history: "any" as const };
  expect(smartTracks(catalog, rules, plays)).toEqual([track, other]);
  expect(smartTracks(catalog, { ...rules, history: "repeated" }, plays)).toEqual([track]);
  plays.delete("a");
  expect(smartTracks(catalog, { ...rules, history: "unplayed" }, plays)).toEqual([track]);
  expect(smartTracks(catalog, { ...rules, history: "played" }, plays)).toEqual([other]);
});

it("persists rules alongside manual playlists and keeps names unique across both kinds", async () => {
  const rules = { genre: "", minDr: null, sampleRate: null, history: "any" as const };
  expect(savePlaylist({ name: "Mix", paths: ["a"] })).toBe(true);
  expect(savePlaylist({ name: "Empty", paths: [], rules })).toBe(false);
  const smart = { name: "Jazz", paths: [], rules: { ...rules, genre: "Jazz" } };
  expect(savePlaylist(smart)).toBe(true);
  expect(savePlaylist({ name: "jazz", paths: ["b"] })).toBe(false);
  vi.resetModules();
  const reopened = await import("./collections");
  const [manual, list] = reopened.useCollections.getState().playlists;
  expect(list).toEqual(smart);
  expect(manual).toEqual({ name: "Mix", paths: ["a"] });
  expect(reopened.savePlaylist({ ...smart, name: "Quiet", rules: { ...rules, minDr: 10 } }, list)).toBe(true);
  expect(reopened.deletePlaylist(reopened.useCollections.getState().playlists[1]!)).toBe(true);
  expect(reopened.useCollections.getState().playlists).toEqual([manual]);
});
