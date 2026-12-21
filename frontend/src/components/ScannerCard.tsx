import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, api, SCAN_STREAM_URL } from "../api/client";
import type { ScanJob, ScanStatus } from "../api/types";
import { formatCount } from "../lib/format";
import { useLibrary } from "../state/library";
import { toast } from "../state/toasts";

const PATH_KEY = "lossless-studio.scan-path";
/** While a scan runs, refresh the library at most this often. */
const LIVE_RELOAD_MS = 3000;

const finished = (job: ScanJob) => job.status === "completed" || job.status === "failed";

export function ScannerCard() {
  const [path, setPath] = useState(() => {
    try {
      return localStorage.getItem(PATH_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [job, setJob] = useState<ScanJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const source = useRef<EventSource | null>(null);
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastReload = useRef({ at: 0, processed: -1 });

  const close = () => {
    if (retry.current !== null) clearTimeout(retry.current);
    retry.current = null;
    source.current?.close();
    source.current = null;
  };

  const onJob = useCallback((next: ScanJob | null) => {
    setJob(next);
    if (!next) {
      close();
      return;
    }
    const reload = useLibrary.getState().reload;
    if (finished(next)) {
      close();
      void reload({ silent: true });
      if (next.status === "failed") {
        setError(next.message ?? "The scan failed.");
        toast.error(next.message ?? "The scan failed.");
      } else {
        toast.success(
          `Scan complete: ${formatCount(next.analyzed)} analyzed, ${formatCount(next.skipped)} unchanged` +
            (next.failed ? `, ${formatCount(next.failed)} failed` : ""),
        );
      }
      return;
    }
    const last = lastReload.current;
    const now = Date.now();
    if (next.processed !== last.processed && now - last.at > LIVE_RELOAD_MS) {
      lastReload.current = { at: now, processed: next.processed };
      void reload({ silent: true });
    }
  }, []);

  const attach = useCallback(() => {
    close();
    const es = new EventSource(SCAN_STREAM_URL);
    source.current = es;
    const poll = async () => {
      try {
        const { job } = await api.scanStatus();
        if (source.current !== es) return;
        onJob(job);
        if (job && !finished(job)) retry.current = setTimeout(poll, LIVE_RELOAD_MS);
      } catch {
        if (source.current !== es) return;
        close();
        setJob(null);
        setError("Lost connection to scan progress.");
      }
    };
    const fallback = () => {
      es.close();
      void poll();
    };
    es.onmessage = (ev: MessageEvent<string>) => {
      try {
        onJob((JSON.parse(ev.data) as ScanStatus).job);
      } catch {
        fallback();
      }
    };
    es.onerror = fallback;
  }, [onJob]);

  // Pick up a scan that is already running (e.g. after a page reload).
  useEffect(() => {
    const ctl = new AbortController();
    api
      .scanStatus(ctl.signal)
      .then((s) => {
        if (s.job && !finished(s.job)) {
          setJob(s.job);
          attach();
        }
      })
      .catch(() => {
        if (!ctl.signal.aborted) setError("Could not read scan status.");
      });
    return () => {
      ctl.abort();
      close();
    };
  }, [attach]);

  const running = !!job && !finished(job);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = path.trim();
    if (!trimmed || running) return;
    setError(null);
    try {
      localStorage.setItem(PATH_KEY, trimmed);
    } catch {
      /* not persisted */
    }
    try {
      const status = await api.startScan(trimmed);
      setJob(status.job);
      lastReload.current = { at: Date.now(), processed: -1 };
      attach();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        toast.info("A scan is already running. Showing its progress.");
        attach();
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const pct = job && job.discovered > 0 ? Math.min(100, (job.processed / job.discovered) * 100) : 0;
  const indeterminate = running && (!job || job.discovered === 0);

  return (
    <form onSubmit={submit} aria-label="Folder scanner">
      <h2 className="mb-1 flex h-6 items-center text-[14px] font-semibold">Folder scanner</h2>
      <p className="mb-3 text-[12px] leading-snug text-white/45">Index and analyze every lossless file in a folder.</p>
      <div className="flex gap-1.5">
        <input
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="~/Music/Lossless"
          spellCheck={false}
          autoComplete="off"
          aria-label="Folder to scan"
          disabled={running}
          className="h-9 min-w-0 flex-1 rounded-xl bg-white/[0.06] px-3 text-[13px] text-white/90 placeholder:text-white/30 disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={running || !path.trim()}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-white px-3.5 text-[13px] font-semibold text-black transition enabled:hover:bg-white/90 enabled:active:scale-95 disabled:opacity-40"
        >
          {running && <Loader2 size={12} className="animate-spin" />}
          Scan
        </button>
      </div>

      {job && (running || job.status === "completed") && (
        <div className="mt-2.5" aria-live="polite">
          <div
            role="progressbar"
            aria-label="Scan progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={indeterminate ? undefined : Math.round(pct)}
            className="h-1.5 overflow-hidden rounded-full bg-white/10"
          >
            <div
              className={`h-full rounded-full bg-white transition-[width] duration-300 ${indeterminate ? "skeleton w-full" : ""}`}
              style={indeterminate ? undefined : { width: `${job.status === "completed" ? 100 : pct}%` }}
            />
          </div>
          <div className="mt-1.5 flex justify-between text-[11px] text-white/55 tabular-nums">
            <span>
              {job.status === "queued"
                ? "Queued…"
                : running
                  ? job.discovered === 0
                    ? "Discovering files…"
                    : `${formatCount(job.processed)} / ${formatCount(job.discovered)}`
                  : `Done · ${formatCount(job.processed)} files`}
            </span>
            {job.failed > 0 && <span className="text-amber-300">{formatCount(job.failed)} failed</span>}
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-[11px] leading-snug text-red-300">
          {error}
        </p>
      )}
    </form>
  );
}
