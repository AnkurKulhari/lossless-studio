import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import App from "./App";
import { api } from "./api/client";
import type { Track, TrackPage } from "./api/types";
import { gridMetrics } from "./components/AlbumGrid";
import { useUi } from "./state/ui";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("switches directly between album and song placeholders and their matching results", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1000);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(500);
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
  } finally {
    await act(async () => root.unmount());
  }
});
