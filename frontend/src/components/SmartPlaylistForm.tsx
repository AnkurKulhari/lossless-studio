import { useMemo, useState } from "react";
import type { Track } from "../api/types";
import { formatSampleRate } from "../lib/format";
import { savePlaylist, smartTracks, type Playlist, type SmartRules } from "../state/collections";
import { useHistory } from "../state/history";

const empty: SmartRules = { genre: "", sampleRate: null, minDr: null, history: "any" };
const field = "mt-1 block h-9 w-full rounded-lg bg-black/25 px-2 text-sm text-white ring-1 ring-white/10";
const label = "min-w-0 text-xs text-white/65";

export function SmartPlaylistForm({ catalog, previous, close }: {
  catalog: Track[]; previous?: Playlist; close: (name?: string) => void;
}) {
  const [name, setName] = useState(previous?.name ?? "");
  const [rules, setRules] = useState(previous?.rules ?? empty);
  const plays = useHistory((s) => s.plays);
  // Keep a saved value editable even if its last matching song has disappeared.
  const genres = useMemo(() => [...new Set([previous?.rules?.genre, ...catalog.map((t) => t.genre?.trim())]
    .filter((g): g is string => !!g))].sort((a, b) => a.localeCompare(b)), [catalog, previous]);
  const rates = useMemo(() => [...new Set([previous?.rules?.sampleRate, ...catalog.map((t) => t.sample_rate)]
    .filter((r): r is number => !!r))].sort((a, b) => a - b), [catalog, previous]);
  const count = useMemo(() => smartTracks(catalog, rules, plays).length, [catalog, rules, plays]);
  const hasRule = !!rules.genre || rules.sampleRate !== null || rules.minDr !== null || rules.history !== "any";

  return (
    <form className="min-h-0 overflow-y-auto p-1" onSubmit={(e) => {
      e.preventDefault();
      if (savePlaylist({ name, paths: [], rules }, previous)) close(name.trim());
    }}>
      <h3 className="font-semibold">{previous ? "Edit smart playlist" : "New smart playlist"}</h3>
      <p className="mb-4 mt-1 text-xs text-white/60">Updates automatically with songs that match all selected rules.</p>
      <label className={label}>Playlist name
        <input className={field} required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <label className={label}>Genre
          <select className={field} value={rules.genre} onChange={(e) => setRules({ ...rules, genre: e.target.value })}>
            <option value="">Any genre</option>
            {genres.map((g) => <option key={g}>{g}</option>)}
          </select>
        </label>
        <label className={label}>Sample rate
          <select className={field} value={rules.sampleRate ?? ""}
            onChange={(e) => setRules({ ...rules, sampleRate: Number(e.target.value) || null })}>
            <option value="">Any rate</option>
            {rates.map((r) => <option key={r} value={r}>{formatSampleRate(r)}</option>)}
          </select>
        </label>
        <label className={label}>Minimum DR score
          <input className={field} type="number" min={0} step={1} placeholder="Any score" value={rules.minDr ?? ""}
            onChange={(e) => setRules({ ...rules, minDr: e.target.value ? e.target.valueAsNumber : null })} />
        </label>
        <label className={label}>Listening history
          <select className={field} value={rules.history}
            onChange={(e) => setRules({ ...rules, history: e.target.value as SmartRules["history"] })}>
            <option value="any">Any play count</option>
            <option value="unplayed">Never played</option>
            <option value="played">Played at least once</option>
            <option value="repeated">Played at least twice</option>
          </select>
        </label>
      </div>
      <div className="mt-5 flex items-center gap-4 text-[13px]">
        <span className="flex-1 text-white/60" aria-live="polite">{hasRule ? count + (count === 1 ? " match" : " matches") : "Choose at least one rule"}</span>
        <button type="button" onClick={() => close()}>Cancel</button>
        <button type="submit" disabled={!name.trim() || !hasRule} className="rounded-xl bg-white px-4 py-2 font-medium text-black disabled:opacity-40">Save</button>
      </div>
    </form>
  );
}
