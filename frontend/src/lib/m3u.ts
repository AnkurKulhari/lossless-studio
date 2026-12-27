import type { Track } from "../api/types";
import type { Playlist } from "../state/collections";

export function parseM3u(text: string, tracks: Track[]) {
  const files = new Set(tracks.map((t) => t.file_path));
  const paths: string[] = [];
  let skipped = 0;
  // File inputs hide the playlist directory. Resolve relative paths only when unambiguous.
  const byName = new Map<string, string[]>();
  for (const path of files) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const group = byName.get(name) ?? [];
    group.push(path);
    byName.set(name, group);
  }
  for (const line of text.split(/\r\n?|\n/)) {
    let path = line.trim();
    if (!path || path.startsWith("#")) continue;
    if (/^file:/i.test(path)) {
      try {
        const url = new URL(path);
        if (url.hostname) { skipped++; continue; }
        path = decodeURIComponent(url.pathname);
      } catch (err) {
        if (!(err instanceof TypeError || err instanceof URIError)) throw err;
        skipped++;
        continue;
      }
    }
    if (files.has(path)) paths.push(path);
    else if (path.startsWith("/") || /^\w+:/.test(path)) skipped++;
    else {
      const suffix = "/" + path.replaceAll("\\", "/").replace(/^(\.\.?\/)+/, "");
      const matches = byName.get(suffix.slice(suffix.lastIndexOf("/") + 1))?.filter((p) => p.endsWith(suffix));
      if (matches?.length === 1) paths.push(matches[0]!);
      else skipped++;
    }
  }
  return { paths, skipped };
}

export async function exportM3u({ name, paths }: Playlist): Promise<string> {
  const native = (window as Window & {
    __TAURI_INTERNALS__?: { invoke: (command: string, args: Playlist) => Promise<string> };
  }).__TAURI_INTERNALS__;
  if (native) return native.invoke("export_playlist", { name, paths });
  if (paths.some((p) => /[\r\n\0]/.test(p))) throw new Error("Invalid playlist path");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(["#EXTM3U\n", paths.join("\n"), "\n"], { type: "audio/x-mpegurl" }));
  link.download = name.replace(/[/\\:]/g, "-") + ".m3u8";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  return link.download;
}
