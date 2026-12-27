import { useRef, useState } from "react";
import { api } from "../api/client";
import type { LyricsBody } from "../api/types";
import { engine } from "../audio/engine";
import { offsetMs, shiftLyrics, stampLine } from "../lib/lyrics";

const button = "rounded-full bg-white/10 px-3 py-2 text-xs font-medium hover:bg-white/20 disabled:opacity-40";

export function LyricsEditor({ initial, previous, preview, cancel }: {
  initial: string; previous: string | null; preview: (lyrics: LyricsBody) => void; cancel: () => void;
}) {
  const [text, setText] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const timed = /(?:^|\n)\s*[\[<]\d+:[0-5]?\d/.test(text);
  const change = (value: string) => { setText(value); setError(""); };
  const stamp = () => {
    const el = area.current!;
    const result = stampLine(text, el.selectionStart, engine.getCurrentTime());
    if (!result) return setError("Select a lyric line to time.");
    change(result.text);
    requestAnimationFrame(() => {
      if (!el.isConnected) return;
      el.focus();
      el.setSelectionRange(result.cursor, result.cursor);
    });
  };
  const read = async (selected: File) => {
    if (selected.size > 400000) return setError("Choose an LRC file under 100,000 characters.");
    setBusy(true);
    try {
      const lyrics = (await selected.text()).replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
      if (!lyrics.trim() || lyrics.length > 100000 || lyrics.includes("\0")) throw new Error("Invalid or oversized lyrics file.");
      change(lyrics);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  const review = async () => {
    setBusy(true);
    try {
      preview(await api.previewLyrics(text));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };
  return (
    <fieldset disabled={busy} className="flex h-full min-h-0 min-w-0 flex-col gap-3 text-white">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-lg font-semibold">Edit lyrics</h2>
        {previous && previous !== text && <button type="button" className={button}
          onClick={() => change(previous)}>Restore previous</button>}
        <input ref={file} type="file" hidden accept=".lrc,.txt" onChange={(e) => {
          const selected = e.target.files?.[0];
          if (selected) void read(selected);
          e.target.value = "";
        }} />
        <button type="button" className={button} onClick={() => file.current?.click()}>Import LRC</button>
      </div>
      <p className="text-xs text-white/70">Select a line and press ⌘ Enter as it starts. The cursor advances to the next line.</p>
      <textarea ref={area} aria-label="Lyrics text" value={text} maxLength={100000} placeholder="Paste lyrics or import an LRC file"
        onChange={(e) => change(e.target.value)} onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); stamp(); }
        }}
        className="lyrics-scroll min-h-0 flex-1 resize-none rounded-xl bg-black/20 p-4 text-base leading-relaxed ring-1 ring-white/15 focus:ring-white/50 focus:outline-none" />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={button} disabled={!text.trim()} onClick={stamp}>Stamp line</button>
        <button type="button" className={button} disabled={!timed} onClick={() => change(shiftLyrics(text, -100))}>100 ms earlier</button>
        <button type="button" className={button} disabled={!timed} onClick={() => change(shiftLyrics(text, 100))}>100 ms later</button>
        <span className="text-xs text-white/70 tabular-nums">Shift {(-offsetMs(text) || 0)} ms</span>
      </div>
      {timed && <p className="text-xs text-white/70">Only timed lines appear during synced playback.</p>}
      {error && <p role="alert" className="text-sm text-red-200">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className={button} onClick={cancel}>Cancel</button>
        <button type="button" disabled={busy || !text.trim()} onClick={review}
          className="rounded-full bg-white px-4 py-2 text-xs font-semibold text-black disabled:opacity-50">Preview</button>
      </div>
    </fieldset>
  );
}
