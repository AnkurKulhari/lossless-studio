import { AlertTriangle, CheckCircle2, Play, X } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { api } from "../api/client";
import type { AnalysisReport, Track, Verdict } from "../api/types";
import { paletteCssGradient, type PaletteName } from "../lib/colormap";
import { formatBytes, formatCount, formatDb, formatHz, formatSpec } from "../lib/format";
import { trackArtist, trackTitle } from "../lib/quality";
import { decodeSpectrogram, type Spectrogram } from "../lib/spectrogram";
import { useLibrary } from "../state/library";
import { usePlayer } from "../state/player";
import { useUi } from "../state/ui";
import { QualityBadge } from "./Badges";
import { Cover } from "./Cover";
import { SpectrogramCanvas } from "./SpectrogramCanvas";

type Tone = "neutral" | "good" | "warn" | "bad";

const TONE_TEXT: Record<Tone, string> = {
  neutral: "text-white",
  good: "text-emerald-300",
  warn: "text-amber-300",
  bad: "text-red-300",
};

function MetricCard({
  label,
  value,
  unit,
  sub,
  tone = "neutral",
  wide,
}: {
  label: string;
  value: ReactNode;
  unit?: string;
  sub?: ReactNode;
  tone?: Tone;
  wide?: boolean;
}) {
  return (
    <div className={`rounded-xl border border-hairline bg-white/[0.045] p-3 ${wide ? "col-span-2" : ""}`}>
      <div className="text-[10.5px] font-semibold tracking-wide text-white/45 uppercase">{label}</div>
      <div className={`mt-1 flex items-baseline gap-1 text-[22px] leading-7 font-semibold tracking-tight tabular-nums ${TONE_TEXT[tone]}`}>
        {value}
        {unit && <span className="text-[12px] font-medium text-white/45">{unit}</span>}
      </div>
      {sub && <div className="mt-0.5 text-[11.5px] leading-snug text-white/50">{sub}</div>}
    </div>
  );
}

const VERDICT: Record<Verdict, { label: string; tone: Tone }> = {
  AUTHENTIC_LOSSLESS: { label: "Authentic Lossless", tone: "good" },
  SUSPECTED_TRANSCODE: { label: "Suspected Transcode", tone: "warn" },
  LOSSY_SOURCE: { label: "Lossy Source", tone: "bad" },
  INCONCLUSIVE: { label: "Inconclusive", tone: "neutral" },
};

function verdictExplanation(r: AnalysisReport["transcode"]): string {
  if (r.explanation) return r.explanation;
  const cut = r.cutoff_hz != null ? formatHz(r.cutoff_hz) : "an unknown frequency";
  switch (r.verdict) {
    case "AUTHENTIC_LOSSLESS":
      return "Spectral energy reaches Nyquist. No sign of a lossy encode.";
    case "SUSPECTED_TRANSCODE":
      return `Energy falls off near ${cut}. This may be decoded from a lossy file.`;
    case "LOSSY_SOURCE":
      return `A hard low-pass at ${cut} matches an MP3 or AAC encode.`;
    default:
      return "Too little loud material to decide.";
  }
}

function VerdictCard({ transcode }: { transcode: AnalysisReport["transcode"] }) {
  const v = VERDICT[transcode.verdict];
  const Icon = v.tone === "good" ? CheckCircle2 : AlertTriangle;
  return (
    <div className="col-span-2 rounded-xl border border-hairline bg-white/[0.045] p-3">
      <div className="text-[10.5px] font-semibold tracking-wide text-white/45 uppercase">Transcode verdict</div>
      <div className={`mt-1 flex items-center gap-2 text-[20px] leading-7 font-semibold tracking-tight ${TONE_TEXT[v.tone]}`}>
        <Icon size={18} strokeWidth={2.25} />
        {v.label}
        {transcode.confidence != null && (
          <span className="ml-auto rounded-full bg-white/10 px-2 py-0.5 text-[11px] font-medium text-white/65 tabular-nums">
            {Math.round(transcode.confidence * 100)}% confidence
          </span>
        )}
      </div>
      <p className="mt-0.5 text-[11.5px] leading-snug text-white/50">{verdictExplanation(transcode)}</p>
    </div>
  );
}

function BitDepthCard({ report }: { report: AnalysisReport }) {
  const b = report.integrity.bit_depth;
  if (b.status === "SILENT") {
    return <MetricCard label="True bit depth" value="Silent" sub="No non-zero samples to measure." />;
  }
  if (b.effective_bits == null) {
    return <MetricCard label="True bit depth" value="–" sub="Not available for this file." />;
  }
  return (
    <>
      <MetricCard
        label="True bit depth"
        value={b.effective_bits}
        unit="bit"
        tone={b.is_zero_padded ? "warn" : "neutral"}
        sub={`in a ${b.container_bits}-bit container`}
      />
      {b.is_zero_padded && (
        <div
          role="alert"
          className="col-span-2 flex gap-2 rounded-xl border border-amber-400/30 bg-amber-400/10 p-3 text-[12px] leading-snug text-amber-200"
        >
          <AlertTriangle size={15} className="mt-0.5 shrink-0" />
          <span>
            Zero-padded container: this {b.container_bits}-bit file carries {b.effective_bits}-bit audio with {b.padded_bits} trailing zero
            bits per sample.
          </span>
        </div>
      )}
    </>
  );
}

function Md5Chip({ status }: { status: AnalysisReport["integrity"]["md5"]["status"] }) {
  const map = {
    MATCH: ["Embedded MD5 matches the audio", "text-emerald-300 bg-emerald-400/10"],
    MISMATCH: ["Embedded MD5 does not match: the audio is damaged", "text-red-300 bg-red-500/15"],
    NOT_PRESENT: ["No embedded MD5 to verify", "text-white/55 bg-white/[0.06]"],
    NOT_APPLICABLE: ["Integrity check does not apply to this format", "text-white/55 bg-white/[0.06]"],
  } as const;
  const [text, cls] = map[status];
  return <div className={`rounded-lg px-3 py-2 text-[12px] ${cls}`}>{text}</div>;
}

interface Loaded {
  report: AnalysisReport | null;
  reportError: string | null;
  spec: Spectrogram | null;
  specError: string | null;
  loading: boolean;
}

function useAnalysis(id: number): Loaded {
  const [state, setState] = useState<Loaded>({ report: null, reportError: null, spec: null, specError: null, loading: true });

  useEffect(() => {
    const ctl = new AbortController();
    const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
    const aborted = (e: unknown) => e instanceof DOMException && e.name === "AbortError";
    const patch = (p: Partial<Loaded>) => !ctl.signal.aborted && setState((s) => ({ ...s, ...p }));

    const report = api.report(id, ctl.signal).then(
      (r) => patch({ report: r }),
      (e) => aborted(e) || patch({ reportError: message(e) }),
    );
    const spec = api.spectrogram(id, ctl.signal).then(
      (p) => {
        try {
          patch({ spec: decodeSpectrogram(p) });
        } catch (e) {
          patch({ specError: message(e) });
        }
      },
      (e) => aborted(e) || patch({ specError: message(e) }),
    );
    void Promise.all([report, spec]).then(() => patch({ loading: false }));
    return () => ctl.abort();
  }, [id]);

  return state;
}

function Skeleton() {
  return (
    <div className="space-y-3" aria-busy="true" aria-label="Loading analysis">
      <div className="skeleton h-20 rounded-xl" />
      <div className="grid grid-cols-2 gap-3">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="skeleton h-[84px] rounded-xl" />
        ))}
      </div>
      <div className="skeleton h-[300px] rounded-xl" />
    </div>
  );
}

const PALETTES: PaletteName[] = ["magma", "inferno"];

function SpectrogramPanel({ spec, error, cutoffHz }: { spec: Spectrogram | null; error: string | null; cutoffHz: number | null }) {
  const [palette, setPalette] = useState<PaletteName>("magma");
  return (
    <section aria-label="Spectrogram" className="mt-4">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-[13px] font-semibold text-white">Spectrogram</h3>
        <div role="group" aria-label="Colour palette" className="flex rounded-md border border-hairline bg-white/[0.06] p-0.5">
          {PALETTES.map((p) => (
            <button
              key={p}
              type="button"
              aria-pressed={palette === p}
              onClick={() => setPalette(p)}
              className={`rounded px-2 py-0.5 text-[11px] capitalize transition ${
                palette === p ? "bg-white/20 text-white" : "text-white/55 hover:text-white"
              }`}
            >
              {p}
            </button>
          ))}
        </div>
      </div>
      {spec ? (
        <>
          <SpectrogramCanvas spec={spec} cutoffHz={cutoffHz} palette={palette} />
          <div className="mt-2.5 flex items-center gap-2 pl-[46px] text-[10.5px] text-white/45 tabular-nums">
            <span>{formatDb(spec.floorDb, 0)}</span>
            <div className="h-2 flex-1 rounded-full ring-1 ring-white/10" style={{ background: paletteCssGradient(palette) }} />
            <span>0 dBFS</span>
          </div>
        </>
      ) : (
        <p role="alert" className="rounded-xl border border-hairline bg-white/[0.04] p-3 text-[12px] text-white/55">
          {error ?? "No spectrogram is stored for this track."}
        </p>
      )}
    </section>
  );
}

export function InspectorDrawer() {
  const id = useUi((s) => s.inspectId);
  const inspect = useUi((s) => s.inspect);
  const items = useLibrary((s) => s.catalog ?? s.items);
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const decks = usePlayer((s) => s.decks);
  const playTracks = usePlayer((s) => s.playTracks);

  const track: Track | undefined = useMemo(() => {
    if (id === null) return undefined;
    return items.find((t) => t.id === id) ?? [nowPlaying, decks.A, decks.B].find((t) => t?.id === id) ?? undefined;
  }, [id, items, nowPlaying, decks]);

  useEffect(() => {
    if (id === null) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && inspect(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [id, inspect]);

  if (id === null) return null;
  return <DrawerBody key={id} id={id} track={track} onClose={() => inspect(null)} onPlay={() => track && playTracks([track], 0)} />;
}

function DrawerBody({ id, track, onClose, onPlay }: { id: number; track: Track | undefined; onClose: () => void; onPlay: () => void }) {
  const { report, reportError, spec, specError, loading } = useAnalysis(id);
  const l = report?.loudness;
  const t = report?.transcode;
  // The fresh report is authoritative: show its verdict even if the track row is stale.
  const badgeTrack = track && t ? { ...track, transcode_verdict: t.verdict } : track;

  const truePeakTone: Tone = l?.true_peak_dbtp == null ? "neutral" : l.true_peak_dbtp > 0 ? "bad" : l.true_peak_dbtp > -1 ? "warn" : "neutral";
  const clipped = l?.clipping.clipped_samples ?? 0;

  return (
    <aside
      role="dialog"
      aria-label="DSP and spectrogram inspector"
      className="absolute top-0 right-0 bottom-[104px] z-30 flex w-[420px] max-w-full flex-col border-l border-hairline bg-chrome/80 shadow-2xl shadow-black/60 backdrop-blur-xl [animation:slide-in_0.22s_ease-out]"
    >
      <header className="flex items-start gap-3 border-b border-hairline p-4">
        <Cover albumId={track?.album_id ?? null} className="size-14" iconSize={22} rounded="rounded-lg" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] leading-5 font-semibold text-white">
            {track ? trackTitle(track) : `Track ${id}`}
          </div>
          <div className="truncate text-[12px] text-white/55">{track ? trackArtist(track) : ""}</div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-white/50 tabular-nums">
            {badgeTrack && <QualityBadge track={badgeTrack} />}
            {report && (
              <span>
                {report.metadata.codec} · {formatSpec(report.metadata.bits_per_sample, report.metadata.sample_rate)} ·{" "}
                {report.metadata.channels === 2 ? "Stereo" : `${report.metadata.channels} ch`}
                {track ? ` · ${formatBytes(track.file_size)}` : ""}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {track && (
            <button
              type="button"
              onClick={onPlay}
              aria-label="Play this track"
              className="grid size-7 place-items-center rounded-full bg-white/10 text-white transition hover:bg-white/20"
            >
              <Play size={13} fill="currentColor" className="ml-0.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close inspector"
            className="grid size-7 place-items-center rounded-full bg-white/10 text-white/80 transition hover:bg-white/20"
          >
            <X size={14} />
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {loading && !report && !reportError ? (
          <Skeleton />
        ) : (
          <>
            {reportError && (
              <p role="alert" className="mb-3 rounded-xl border border-red-400/30 bg-red-500/10 p-3 text-[12px] text-red-200">
                {reportError}
              </p>
            )}
            {report && l && t && (
              <div className="grid grid-cols-2 gap-3">
                <VerdictCard transcode={t} />
                <MetricCard
                  label="Cutoff"
                  value={t.cutoff_hz != null ? formatHz(t.cutoff_hz) : "None"}
                  tone={t.cutoff_hz != null ? "warn" : "neutral"}
                  sub={t.nyquist_hz != null ? `Nyquist ${formatHz(t.nyquist_hz)}` : undefined}
                />
                <BitDepthCard report={report} />
                <MetricCard
                  label="DR score"
                  value={l.dr_score != null ? `DR${l.dr_score}` : "–"}
                  sub={l.crest_factor_db != null ? `Crest factor ${formatDb(l.crest_factor_db)} dB` : undefined}
                />
                <MetricCard label="Integrated" value={formatDb(l.integrated_lufs)} unit="LUFS" />
                <MetricCard label="Loudness range" value={formatDb(l.loudness_range_lu)} unit="LU" />
                <MetricCard
                  label="True peak"
                  value={formatDb(l.true_peak_dbtp)}
                  unit="dBTP"
                  tone={truePeakTone}
                  sub={truePeakTone === "bad" ? "Over full scale" : truePeakTone === "warn" ? "Above −1 dBTP" : undefined}
                />
                <MetricCard
                  label="Clipped samples"
                  value={formatCount(clipped)}
                  tone={clipped > 0 ? "warn" : "neutral"}
                  sub={
                    clipped > 0
                      ? `${formatCount(l.clipping.clip_events)} events · longest run ${formatCount(l.clipping.longest_run)}`
                      : "No clipping found"
                  }
                />
                <div className="col-span-2">
                  <Md5Chip status={report.integrity.md5.status} />
                </div>
              </div>
            )}
            <SpectrogramPanel spec={spec} error={specError} cutoffHz={t?.cutoff_hz ?? null} />
          </>
        )}
      </div>
    </aside>
  );
}
