import { ChevronLeft, ChevronRight, Play } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { LibraryHealth, Track } from "../api/types";
import { formatBytes, formatCount, formatSpec } from "../lib/format";
import { isTranscode, trackArtist, trackTitle } from "../lib/quality";
import { useCovers } from "../state/covers";
import { usePlayer } from "../state/player";
import { useUi } from "../state/ui";
import { Rows } from "./CollectionRows";
import { Cover } from "./Cover";

const labels = {
  integrity: "File or checksum errors",
  decoder: "Decoder unavailable",
  transcode: "Possible transcodes",
  clipping: "Clipped samples",
  tags: "Missing metadata",
  artwork: "Missing artwork",
  duplicates: "Duplicates",
};
type Category = keyof typeof labels;
const evidence = {
  pcm: "Matching audio checksums",
  chromaprint: "Matching Chromaprint fingerprints",
  analysis: "Possible match from duration, loudness and peaks",
};
const action = "shrink-0 rounded-lg bg-white/[0.07] px-2.5 py-2 text-xs hover:bg-white/15";
const note = "text-xs leading-5 text-white/55";

function missingTags(t: Track) {
  return [!t.title?.trim() && "title", !t.artist?.trim() && "artist", !t.album?.trim() && "album"].filter(Boolean).join(", ");
}

function detail(t: Track, category: Category) {
  switch (category) {
    case "integrity": return t.error || "FLAC checksum mismatch";
    case "decoder": return t.error || "Decoder unavailable";
    case "tags": return "Missing " + missingTags(t);
    case "clipping": return formatCount(t.clipped_samples!) + " clipped samples";
    case "transcode": return t.transcode_verdict === "LOSSY_SOURCE" ? "Lossy source" : "Suspected transcode";
    case "artwork": return t.album || "No album tag";
    case "duplicates": return [t.codec, formatSpec(t.bit_depth, t.sample_rate), formatBytes(t.file_size),
      t.dr_score != null && "DR " + t.dr_score].filter(Boolean).join(" · ");
  }
}

export function HealthDashboard({ catalog }: { catalog: Track[] }) {
  const [report, setReport] = useState<LibraryHealth>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const ctl = new AbortController();
    setReport(undefined);
    setError("");
    api.libraryHealth(ctl.signal).then((data) => {
      if (!ctl.signal.aborted) setReport(data);
    }).catch((err) => {
      if (!ctl.signal.aborted) setError(String(err));
    });
    return () => ctl.abort();
  }, [catalog, retry]);

  if (error) return <div role="alert" className={note}>{error} <button type="button" className={action} onClick={() => setRetry(retry + 1)}>Retry</button></div>;
  if (!report) return <p className={note}>Checking the latest scan…</p>;
  return <Results report={report} catalog={catalog} />;
}

function Results({ catalog, report }: { catalog: Track[]; report: LibraryHealth }) {
  const [category, select] = useState<Category | null>(null);
  const [group, setGroup] = useState<number | null>(null);
  const versions = useCovers((s) => s.versions);
  const { issues, duplicates } = useMemo(() => {
    const missing = new Set(report.missing_artwork);
    const lookup = new Map(catalog.map((t) => [t.id, t]));
    const duplicates = report.duplicates.map(({ match, track_ids }) => ({
      match, tracks: track_ids.map((id) => lookup.get(id)).filter((t) => t !== undefined),
    })).filter((g) => g.tracks.length > 1);
    const issues = {
      integrity: catalog.filter((t) => t.status === "error" || t.md5_status === "MISMATCH"),
      decoder: catalog.filter((t) => t.status === "decoder_unavailable"),
      transcode: catalog.filter(isTranscode),
      clipping: catalog.filter((t) => (t.clipped_samples ?? 0) > 0),
      tags: catalog.filter((t) => t.status !== "error" && missingTags(t)),
      artwork: catalog.filter((t) => {
        if (t.status === "error") return false;
        const version = t.album_id == null ? undefined : versions[t.album_id];
        return version ? version === "none" : missing.has(t.id);
      }),
    };
    return { issues, duplicates };
  }, [catalog, report, versions]);

  if (!category) return (
    <div className="min-h-0 overflow-y-auto">
      <p className={note}>{formatCount(catalog.length)} tracks checked · A track may appear in several categories.</p>
      <div className="mt-3 grid grid-cols-2 gap-2">
        {(Object.keys(labels) as Category[]).map((key) => {
          const count = key === "duplicates" ? duplicates.length : issues[key].length;
          return (
            <button type="button" key={key} aria-label={labels[key]} disabled={!count} onClick={() => select(key)}
              className="rounded-2xl bg-white/[0.055] p-4 text-left enabled:hover:bg-white/10 disabled:text-white/50">
              <span className="flex items-center justify-between text-2xl font-semibold tabular-nums">
                {formatCount(count)}{count > 0 && <ChevronRight size={16} />}
              </span>
              <span className="text-[13px]">{key === "duplicates" ? "Duplicate groups" : labels[key]}</span>
            </button>
          );
        })}
      </div>
    </div>
  );

  const selected = group === null ? null : duplicates[group];
  const tracks = category === "duplicates" ? selected?.tracks : issues[category];
  return (
    <>
      <div className="flex items-center gap-3">
        <button type="button" className={action} aria-label="Back" onClick={() => selected ? setGroup(null) : select(null)}>
          <ChevronLeft size={15} />
        </button>
        <h3 className="text-sm font-semibold">{selected ? evidence[selected.match] : labels[category]}</h3>
        <span className={note}>{formatCount(tracks?.length ?? duplicates.length)}</span>
      </div>
      {!tracks ? (
        <>
          <p className={note}>Review each recording before deciding which copy to keep. No files are removed.</p>
          <Rows count={duplicates.length}>{(i) => {
            const { tracks, match } = duplicates[i]!;
            const first = tracks[0]!;
            return (
              <button type="button" className="flex w-full items-center gap-3 text-left" onClick={() => setGroup(i)}>
                <Cover albumId={first.album_id} className="size-10" />
                <span className="min-w-0 flex-1 truncate text-sm">{trackTitle(first)} · {trackArtist(first)}
                  <span className={"block truncate " + note}>{evidence[match]}</span>
                </span>
                <span className={note}>{tracks.length} files</span><ChevronRight size={15} />
              </button>
            );
          }}</Rows>
        </>
      ) : (
        <Rows key={category + group} count={tracks.length}>{(i) => {
          const track = tracks[i]!;
          const title = trackTitle(track);
          const ui = useUi.getState();
          return (
            <>
              {track.status === "ok" && <button type="button" aria-label={"Play " + title} className={action}
                onClick={() => usePlayer.getState().playTracks([track], 0)}><Play size={13} /></button>}
              <button type="button" className="min-w-0 flex-1 text-left" aria-label={"Inspect " + title}
                title={track.file_path + "\n" + detail(track, category)}
                onClick={() => { ui.setPanel(null); ui.inspect(track.id); }}>
                <span className="block truncate text-[13px] font-medium">{title} · {trackArtist(track)}</span>
                <span className="block truncate text-xs text-white/65">{detail(track, category)}</span>
                <span dir="rtl" className="block truncate text-left text-[11px] text-white/45"><bdi dir="ltr">{track.file_path}</bdi></span>
              </button>
              {category === "tags" && <button type="button" className={action} onClick={() => {
                ui.setPanel(null);
                ui.setSelection([track.id]);
                ui.setBatchOpen(true);
              }}>Edit tags</button>}
              {selected && i > 0 && <button type="button" className={action} title="Compare with the first file" onClick={() => {
                ui.setPanel(null);
                ui.setAbPanelOpen(true);
                usePlayer.getState().compare(tracks[0]!, track);
              }}>A/B compare</button>}
            </>
          );
        }}</Rows>
      )}
    </>
  );
}
