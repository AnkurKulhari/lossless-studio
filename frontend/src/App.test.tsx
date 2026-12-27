import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import App from "./App";
import { api } from "./api/client";
import type { Track, TrackPage } from "./api/types";
import { gridMetrics } from "./components/AlbumGrid";
import { useCollections } from "./state/collections";
import { usePlayer } from "./state/player";
import { useCovers } from "./state/covers";
import { useHistory } from "./state/history";
import { usePreferences } from "./state/preferences";
import { useLibrary } from "./state/library";
import { albumsFor } from "./state/visible";
import { useUi } from "./state/ui";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useUi.setState(useUi.getInitialState());
});

function mockViewport() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1000);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(500);
}

it("switches directly between album and song placeholders and their matching results", async () => {
  mockViewport();
  const page = (title: string): TrackPage => ({
    limit: 1000, offset: 0, total: 1,
    items: [{ id: 1, title, album_id: 2, album: "First album", artist: "Artist", file_path: "a.flac" } as Track],
  });
  let respond: (page: TrackPage) => void;
  vi.spyOn(api, "listTracks").mockImplementation(() => new Promise((resolve) => { respond = resolve; }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    const cards = host.querySelectorAll('[aria-label="Albums"][aria-busy="true"] [role="presentation"]:first-child .skeleton.aspect-square');
    expect(cards).toHaveLength(gridMetrics(1000).columns);
    await act(async () => respond(page("Old song")));
    expect(host.textContent).toContain("First album");
    await act(async () => useUi.getState().setSection("all"));
    expect(host.textContent).not.toContain("Old song");
    const tracks = host.querySelector('[aria-label="Tracks"][aria-busy="true"]');
    expect(tracks?.querySelectorAll('[role="columnheader"]')).toHaveLength(8);
    const row = tracks?.querySelector<HTMLElement>(".skeleton")?.parentElement;
    expect(row).toBeTruthy();
    await act(async () => respond(page("New song")));
    expect(host.textContent).toContain("New song");
    expect(host.querySelector<HTMLElement>('[aria-rowindex="2"]')?.style.height).toBe(row?.style.height);
    expect(host.querySelector(".skeleton")).toBeNull();
    const artwork = host.querySelector('[aria-rowindex="2"] img');
    expect(artwork?.getAttribute("src")).toContain("thumbnail=true");
    await act(async () => useUi.getState().setSection("albums"));
    expect(host.querySelector('[aria-label="Albums"]')?.closest("[inert]")).toBeNull();
    expect(artwork?.closest("[inert]")).toBeTruthy();
    await act(async () => useUi.getState().setSection("all"));
    expect(host.querySelector('[aria-rowindex="2"] img')).toBe(artwork);
    expect(artwork?.closest("[inert]")).toBeNull();
    expect(api.listTracks).toHaveBeenCalledTimes(2);
    await act(async () => useUi.getState().setFacets({ bitDepths: [24] }));
    expect(api.listTracks).toHaveBeenCalledTimes(3);
    await act(async () => respond(page("Filtered song")));
    expect(host.textContent).toContain("Filtered song");
  } finally {
    await act(async () => root.unmount());
  }
});

it("reuses album groups, mounted rows and thumbnails across large library switches", async () => {
  mockViewport();
  const items = Array.from({ length: 3000 }, (_, id) => ({
    id, album_id: 100 + Math.floor(id / 10), track_number: id % 10, file_path: "/" + id + ".flac",
  } as Track));
  const list = vi.spyOn(api, "listTracks").mockImplementation(async (params) => {
    const offset = Number(params.get("offset"));
    return { items: items.slice(offset, offset + 1000), offset, limit: 1000, total: items.length };
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  const navigate = (section: "all" | "recent") => act(async () => useUi.getState().setSection(section));
  try {
    await act(async () => root.render(<App />));
    await navigate("recent");
    const albums = albumsFor(useLibrary.getState().items);
    expect(albums).toHaveLength(300);
    const cover = host.querySelector<HTMLImageElement>('[role="listitem"] img')!;
    Object.defineProperties(cover, { naturalWidth: { value: 1500 }, naturalHeight: { value: 1500 } });
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob()));
    vi.stubGlobal("URL", class extends URL { static createObjectURL() { return "blob:small-cover"; } });
    cover.dispatchEvent(new Event("load"));
    expect(drawImage).toHaveBeenCalledWith(cover, 0, 0, 480, 480);
    await navigate("all");
    const row = host.querySelector('[aria-rowindex="2"]')!;
    expect(row.querySelector("img")?.getAttribute("src")).toBe("blob:small-cover");
    const calls = list.mock.calls.length;
    for (let n = 0; n < 3; n++) {
      await navigate("recent");
      expect(albumsFor(useLibrary.getState().items)).toBe(albums);
      expect(host.querySelector('[role="listitem"] img')).toBe(cover);
      await navigate("all");
      expect(host.querySelector('[aria-rowindex="2"]')).toBe(row);
    }
    expect(list).toHaveBeenCalledTimes(calls);
    expect(drawImage).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("browses artist albums and personal rankings, then pauses and clears history in Settings", async () => {
  mockViewport();
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(500);
  const items = [
    { id: 1, title: "One", artist: "Artist", album: "Earlier", album_id: 1, year: 2019, file_path: "1.flac" },
    { id: 2, title: "Two", artist: "Guest", album_artist: "Artist", album: "Later", album_id: 2, year: 2020, file_path: "2.flac" },
    { id: 3, title: "Three", artist: "Other", album: "Elsewhere", album_id: 3, file_path: "3.flac" },
  ] as Track[];
  const list = vi.spyOn(api, "listTracks").mockResolvedValue({ items, total: 3, limit: 1000, offset: 0 });
  useHistory.setState({ plays: new Map([
    ["1.flac", { count: 2, lastPlayed: 1000 }],
    ["2.flac", { count: 1, lastPlayed: 2000 }],
  ]) });
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) => host.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]');
  const click = (label: string) => act(async () => {
    const target = button(label) ?? [...host.querySelectorAll("button")].find((item) => item.textContent === label);
    expect(target, label).toBeTruthy();
    target!.click();
  });
  const rows = () => [...host.querySelectorAll('[role="dialog"] li button:first-child')].map((row) => row.getAttribute("aria-label"));
  const dialog = HTMLDialogElement.prototype;
  Object.assign(dialog, { showModal: vi.fn(), close: vi.fn() });
  try {
    await act(async () => root.render(<App />));
    await click("Artists");
    await click("View artist Artist");
    expect(rows()).toEqual(["View album Later", "View album Earlier"]);
    await click("View album Later");
    expect(rows()).toEqual(["Play Two"]);
    await click("Back to artist");
    await click("Most Played");
    expect(rows()).toEqual(["Play One", "Play Two"]);
    await click("Listening history");
    expect(rows()).toEqual(["Play Two", "Play One"]);
    await click("Most Played");
    expect(rows()).toEqual(["Play One", "Play Two"]);
    expect(list).toHaveBeenCalledOnce();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true })); });
    expect(dialog.showModal).toHaveBeenCalledOnce();
    await click("Keep listening history");
    expect(usePreferences.getState().recordHistory).toBe(false);
    await click("Clear listening history");
    expect(useHistory.getState().plays.size).toBe(2);
    await click("Clear");
    expect(useHistory.getState().plays.size).toBe(0);
    await click("Close Settings");
    expect(dialog.close).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    Reflect.deleteProperty(dialog, "showModal");
    Reflect.deleteProperty(dialog, "close");
    usePreferences.setState(usePreferences.getInitialState());
    useHistory.setState(useHistory.getInitialState());
    localStorage.clear();
  }
});

const song = (id: number) => ({
  id, file_path: "/folder" + id + "/song.flac", album_id: id, title: "Song " + id, artist: "Artist",
  album: "Record", status: "ok", genre: "Rock", sample_rate: 44100, bit_depth: 16, file_size: 25000000,
} as Track);

it("loads health only on demand and opens a duplicate pair for comparison", async () => {
  mockViewport();
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(500);
  const items = [
    song(1), song(2), { ...song(3), md5_status: "MISMATCH", clipped_samples: 5, title: null },
    { ...song(4), transcode_verdict: "SUSPECTED_TRANSCODE" as const },
    { ...song(5), status: "decoder_unavailable" as const }, { ...song(6), status: "error" as const },
  ];
  vi.spyOn(api, "listTracks").mockResolvedValue({ items, total: items.length, limit: 1000, offset: 0 });
  const health = vi.spyOn(api, "libraryHealth").mockResolvedValue({
    missing_artwork: [1, 2], duplicates: [{ match: "pcm", track_ids: [1, 2] }],
  });
  const compare = vi.fn();
  usePlayer.setState({ compare });
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) => host.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]')!;
  try {
    await act(async () => root.render(<App />));
    expect(health).not.toHaveBeenCalled();
    await act(async () => button("Library Health").click());
    expect(health).toHaveBeenCalledOnce();
    expect(button("File or checksum errors").textContent).toMatch(/^2/);
    expect(button("Decoder unavailable").textContent).toMatch(/^1/);
    expect(button("Possible transcodes").textContent).toMatch(/^1/);
    expect(button("Missing metadata").textContent).toMatch(/^1/);
    expect(button("Clipped samples").textContent).toMatch(/^1/);
    expect(button("Missing artwork").textContent).toMatch(/^2/);
    await act(async () => useCovers.getState().setVersion(2, "new"));
    expect(button("Missing artwork").textContent).toMatch(/^1/);
    await act(async () => button("Duplicates").click());
    const group = host.querySelector<HTMLButtonElement>('[aria-label="Library Health"][role="dialog"] li button')!;
    expect(group.textContent).toContain("Matching audio checksums");
    await act(async () => group.click());
    expect(host.textContent).toContain("/folder1/song.flac");
    expect(host.textContent).toContain("/folder2/song.flac");
    await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === "A/B compare")!.click());
    expect(compare).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), expect.objectContaining({ id: 2 }));
    expect(useUi.getState().abPanelOpen).toBe(true);
    expect(useUi.getState().panel).toBeNull();
  } finally {
    await act(async () => root.unmount());
    usePlayer.setState(usePlayer.getInitialState());
    useCovers.setState(useCovers.getInitialState());
  }
});

it("creates and edits a smart playlist that reacts to history and new library tracks", async () => {
  mockViewport();
  useCollections.setState({ playlists: [{ name: "Manual", paths: [] }] });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(500);
  const items = [song(1), { ...song(2), genre: "Jazz" }];
  vi.spyOn(api, "listTracks").mockImplementation(async () => ({ items, total: items.length, limit: 1000, offset: 0 }));
  const host = document.createElement("div");
  const root = createRoot(host);
  const panel = () => host.querySelector<HTMLElement>('[role="dialog"][aria-label="Playlists"]')!;
  const click = (text: string) => act(async () => {
    [...panel().querySelectorAll("button")].find((b) => b.textContent?.trim() === text || b.getAttribute("aria-label") === text)!.click();
  });
  const change = (selector: string, value: string) => act(async () => {
    const input = panel().querySelector<HTMLInputElement | HTMLSelectElement>(selector)!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, value);
    input.dispatchEvent(new Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
  document.body.append(host);
  try {
    await act(async () => root.render(<App />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Playlists"]')!.click());
    await click("New smart playlist");
    await change("form input[required]", "Fresh Rock");
    await change("label:first-child select", "Rock");
    await change("label:last-child select", "unplayed");
    expect(panel().textContent).toContain("1 match");
    await click("Save");
    expect(panel().textContent).toContain("Song 1");
    expect(panel().textContent).not.toContain("Song 2");
    await act(async () => useHistory.setState({ plays: new Map([[song(1).file_path, { count: 1, lastPlayed: 100 }]]) }));
    expect(panel().textContent).toContain("No songs match");
    items.push(song(3));
    await act(async () => useLibrary.getState().reload({ silent: true }));
    expect(panel().textContent).toContain("Song 3");
    await click("Edit rules");
    await change("label:last-child select", "played");
    await click("Save");
    expect(panel().textContent).toContain("Song 1");
    expect(panel().textContent).not.toContain("Song 3");
    expect(useCollections.getState().playlists[1]).toMatchObject({ name: "Fresh Rock", paths: [], rules: { history: "played" } });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useHistory.setState(useHistory.getInitialState());
    useCollections.setState(useCollections.getInitialState());
    localStorage.clear();
  }
});
