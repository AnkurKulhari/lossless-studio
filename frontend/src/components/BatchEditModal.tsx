import { AlertTriangle, CheckCircle2, Loader2, Trash2, X, XCircle } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent, type Ref } from "react";
import { api } from "../api/client";
import type { BatchTagsResponse, TagField, TagUpdate, Track } from "../api/types";
import { formatCount } from "../lib/format";
import { isCaf, trackTitle } from "../lib/quality";
import { buildUpdate, initialForm, isReadOnlyError, TAG_FIELDS, validateField, type FieldSpec, type FormState } from "../lib/tags";
import { useLibrary } from "../state/library";
import { toast } from "../state/toasts";
import { useUi } from "../state/ui";

const API_MAX_IDS = 1000;

const LAYOUT: TagField[][] = [
  ["title"],
  ["artist"],
  ["album"],
  ["album_artist"],
  ["genre", "date"],
  ["track_number", "track_total"],
  ["disc_number", "disc_total"],
];

const PLACEHOLDER: Partial<Record<TagField, string>> = {
  date: "YYYY or YYYY-MM-DD",
  track_number: "1",
  track_total: "12",
  disc_number: "1",
  disc_total: "2",
};

export function BatchEditModal() {
  const open = useUi((s) => s.batchOpen);
  const selection = useUi((s) => s.selection);
  const items = useLibrary((s) => s.catalog ?? s.items);
  if (!open) return null;
  const tracks = items.filter((t) => selection.has(t.id));
  if (tracks.length === 0) return null;
  return <Editor tracks={tracks} />;
}

function RecoverTags({ track, apply }: { track: Track; apply: (tags: TagUpdate) => void }) {
  const [term, setTerm] = useState([track.artist, track.title || trackTitle(track).replace(/\.[^.]+$/, "")].filter(Boolean).join(" "));
  const [matches, setMatches] = useState<TagUpdate[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const lookup = async (source: "library" | "acoustid" | "itunes") => {
    setBusy(true);
    setMatches([]);
    setMessage("");
    try {
      const results = await api.lookupMetadata(track.id, source, source === "itunes" ? term.trim() : undefined);
      setMatches(results);
      if (!results.length) setMessage("No matches. Try another source.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const button = "rounded-lg bg-white/10 px-3 py-2 hover:bg-white/15 disabled:opacity-50";
  return (
    <details className="rounded-xl bg-white/5 px-3 py-2 text-xs">
      <summary className="cursor-pointer font-medium">Recover missing tags</summary>
      <fieldset disabled={busy} className="mt-3 grid gap-2">
        <div className="flex gap-2">
          <button type="button" className={button} onClick={() => lookup("library")}>Match library audio</button>
          <button type="button" className={button} onClick={() => lookup("acoustid")}>Identify with AcoustID</button>
        </div>
        <p className="text-white/60">AcoustID receives the fingerprint and duration. iTunes receives the search text below.</p>
        <div className="flex gap-2">
          <input aria-label="Title or artist" value={term} maxLength={300} onChange={(e) => setTerm(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); if (term.trim()) void lookup("itunes"); }
            }} className="min-w-0 flex-1 rounded-lg bg-black/25 px-2" />
          <button type="button" disabled={!term.trim()} className={button} onClick={() => lookup("itunes")}>Search iTunes</button>
        </div>
      </fieldset>
      {(busy || message) && <p role="status" className="mt-2 text-white/70">{busy ? "Searching…" : message}</p>}
      {matches.length > 0 && <div className="mt-2 max-h-40 overflow-auto">
        <p className="mb-1 text-white/60">Choose a match to fill blank fields. Review before saving.</p>
        {matches.map((match, i) => (
          <button key={i} type="button" onClick={() => apply(match)}
            className="block w-full rounded-lg p-2 text-left hover:bg-white/10">
            <span className="block truncate font-medium">{[match.title, match.artist].filter(Boolean).join(" · ")}</span>
            <span className="block truncate text-white/60">{[match.album, match.date, match.genre].filter(Boolean).join(" · ")}</span>
          </button>
        ))}
      </div>}
    </details>
  );
}

function Editor({ tracks }: { tracks: Track[] }) {
  const setBatchOpen = useUi((s) => s.setBatchOpen);
  const clearSelection = useUi((s) => s.clearSelection);
  const { initial, mixed } = useMemo(() => {
    const r = initialForm(tracks);
    return { initial: r.form, mixed: r.mixed };
    // Tracks are fixed for the life of the dialog; edits to the library underneath must not reset the form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [form, setForm] = useState<FormState>(initial);
  const suggested = useRef(new Set<TagField>());
  const [errors, setErrors] = useState<Partial<Record<TagField, string>>>({});
  const [saving, setSaving] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [result, setResult] = useState<BatchTagsResponse | null>(null);
  const firstInput = useRef<HTMLInputElement>(null);

  const cafTracks = useMemo(() => tracks.filter(isCaf), [tracks]);
  const allReadOnly = cafTracks.length === tracks.length;
  const { update, errors: liveErrors } = buildUpdate(form, initial);
  const changeCount = Object.keys(update).length + Object.keys(liveErrors).length;

  const close = () => !saving && setBatchOpen(false);

  useEffect(() => {
    firstInput.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !saving && setBatchOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [saving, setBatchOpen]);

  const setField = (key: TagField, patch: Partial<FormState[TagField]>) => {
    suggested.current.delete(key);
    setForm((f) => ({ ...f, [key]: { ...f[key], ...patch } }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  };

  const fillMissing = (tags: TagUpdate) => {
    const next = { ...form };
    // Switching matches replaces only untouched suggestions from the last match.
    for (const key of suggested.current) next[key] = initial[key];
    const filled = new Set<TagField>();
    for (const spec of TAG_FIELDS) {
      const field = next[spec.key];
      const value = tags[spec.key];
      if (field.mode !== "keep" || field.value.trim() || value == null) continue;
      const valid = validateField(spec, String(value));
      if ("value" in valid) {
        next[spec.key] = { mode: "set", value: String(valid.value) };
        filled.add(spec.key);
      }
    }
    if (!filled.size) return toast.info("No new tags for the remaining blank fields.");
    suggested.current = filled;
    setForm(next);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const built = buildUpdate(form, initial);
    setErrors(built.errors);
    setRequestError(null);
    if (Object.keys(built.errors).length > 0 || Object.keys(built.update).length === 0) return;

    setSaving(true);
    try {
      const ids = tracks.map((t) => t.id);
      const merged: BatchTagsResponse = { updated: 0, failed: 0, results: [] };
      for (let i = 0; i < ids.length; i += API_MAX_IDS) {
        const r = await api.batchTags(ids.slice(i, i + API_MAX_IDS), built.update);
        merged.updated += r.updated;
        merged.failed += r.failed;
        merged.results.push(...r.results);
      }
      const okIds = merged.results.filter((r) => r.ok).map((r) => r.track_id);
      if (okIds.length > 0) {
        useLibrary.getState().patchTags(okIds, built.update);
        void useLibrary.getState().reload({ silent: true }); // album membership may have changed
      }
      if (merged.failed === 0) {
        toast.success(`Updated ${formatCount(merged.updated)} ${merged.updated === 1 ? "file" : "files"}.`);
        clearSelection();
        setBatchOpen(false);
      } else {
        setResult(merged);
      }
    } catch (err) {
      setRequestError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const byId = new Map(tracks.map((t) => [t.id, t]));

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/55 p-6 backdrop-blur-sm [animation:fade-in_0.15s_ease-out]" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <form
        onSubmit={submit}
        role="dialog"
        aria-modal="true"
        aria-labelledby="batch-title"
        className="flex max-h-full w-full max-w-[580px] flex-col overflow-hidden rounded-2xl border border-hairline bg-[#2a2a2d]/95 shadow-2xl shadow-black/70 backdrop-blur-xl [animation:pop-in_0.18s_ease-out]"
      >
        <header className="flex items-center justify-between border-b border-hairline px-5 py-3.5">
          <div>
            <h2 id="batch-title" className="text-[15px] font-semibold text-white">
              Edit Metadata
            </h2>
            <p className="text-[12px] text-white/50 tabular-nums">
              {formatCount(tracks.length)} {tracks.length === 1 ? "track" : "tracks"} selected. Audio data is never rewritten.
            </p>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="grid size-7 place-items-center rounded-full bg-white/10 text-white/75 transition hover:bg-white/20"
          >
            <X size={14} />
          </button>
        </header>

        {result ? (
          <ResultView result={result} byId={byId} onDone={() => (clearSelection(), setBatchOpen(false))} />
        ) : (
          <>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
              {cafTracks.length > 0 && (
                <div
                  role="alert"
                  className={`flex gap-2.5 rounded-xl border p-3 text-[12.5px] leading-snug ${
                    allReadOnly ? "border-red-400/30 bg-red-500/10 text-red-200" : "border-amber-400/30 bg-amber-400/10 text-amber-200"
                  }`}
                >
                  <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                  <div>
                    <strong className="font-semibold">
                      {allReadOnly
                        ? "These files are read-only."
                        : `${formatCount(cafTracks.length)} of ${formatCount(tracks.length)} selected files are read-only.`}
                    </strong>{" "}
                    CAF containers cannot hold editable tags, so changes to {allReadOnly ? "them" : "those files"} will be rejected
                    {allReadOnly ? "." : " while the rest are saved."}
                    <ul className="mt-1 list-disc pl-4 text-[11.5px] opacity-80">
                      {cafTracks.slice(0, 3).map((t) => (
                        <li key={t.id} className="truncate">
                          {trackTitle(t)}
                        </li>
                      ))}
                      {cafTracks.length > 3 && <li>and {formatCount(cafTracks.length - 3)} more</li>}
                    </ul>
                  </div>
                </div>
              )}

              {requestError && (
                <div role="alert" className="rounded-xl border border-red-400/30 bg-red-500/10 p-3 text-[12.5px] text-red-200">
                  {requestError}
                </div>
              )}

              {tracks.length === 1 && !allReadOnly && !saving && (
                <RecoverTags track={tracks[0]!} apply={fillMissing} />
              )}
              {LAYOUT.map((row, r) => (
                <div key={r} className={`grid gap-3 ${row.length === 2 ? "grid-cols-2" : "grid-cols-1"}`}>
                  {row.map((key) => {
                    const spec = TAG_FIELDS.find((f) => f.key === key)!;
                    return (
                      <Field
                        key={key}
                        spec={spec}
                        label={groupLabel(key, spec)}
                        state={form[key]}
                        mixed={mixed[key]}
                        error={errors[key] ?? liveErrors[key]}
                        showError={!!errors[key]}
                        inputRef={r === 0 ? firstInput : undefined}
                        disabled={saving}
                        onChange={(patch) => setField(key, patch)}
                      />
                    );
                  })}
                </div>
              ))}
            </div>

            <footer className="flex items-center justify-between gap-3 border-t border-hairline px-5 py-3.5">
              <span className="text-[12px] text-white/45 tabular-nums">
                {changeCount === 0 ? "No changes yet" : `${changeCount} ${changeCount === 1 ? "field" : "fields"} to change`}
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={close}
                  disabled={saving}
                  className="h-8 rounded-lg bg-white/10 px-4 text-[13px] font-medium text-white transition hover:bg-white/20 disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving || changeCount === 0 || allReadOnly}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-4 text-[13px] font-semibold text-white transition enabled:hover:brightness-110 enabled:active:scale-[0.98] disabled:opacity-40"
                >
                  {saving && <Loader2 size={13} className="animate-spin" />}
                  {saving ? "Saving…" : "Save"}
                </button>
              </div>
            </footer>
          </>
        )}
      </form>
    </div>
  );
}

const groupLabel = (key: TagField, spec: FieldSpec): string =>
  key === "track_total" ? "Track total" : key === "disc_total" ? "Disc total" : key === "track_number" ? "Track number" : key === "disc_number" ? "Disc number" : spec.label;

function Field({
  spec,
  label,
  state,
  mixed,
  error,
  showError,
  inputRef,
  disabled,
  onChange,
}: {
  spec: FieldSpec;
  label: string;
  state: FormState[TagField];
  mixed: boolean;
  error: string | undefined;
  showError: boolean;
  inputRef?: Ref<HTMLInputElement>;
  disabled: boolean;
  onChange: (patch: Partial<FormState[TagField]>) => void;
}) {
  const removing = state.mode === "remove";
  const id = `tag-${spec.key}`;
  return (
    <div>
      <div className="mb-1 flex items-center justify-between">
        <label htmlFor={id} className="text-[11.5px] font-medium text-white/55">
          {label}
          {state.mode === "set" && <span className="ml-1.5 text-accent">edited</span>}
        </label>
        <button
          type="button"
          onClick={() => onChange(removing ? { mode: "keep" } : { mode: "remove" })}
          disabled={disabled}
          aria-pressed={removing}
          className={`inline-flex items-center gap-1 text-[11px] transition ${removing ? "text-red-300" : "text-white/35 hover:text-white/70"}`}
        >
          <Trash2 size={10} /> {removing ? "Will be removed. Undo" : "Remove tag"}
        </button>
      </div>
      <input
        id={id}
        ref={inputRef}
        value={removing ? "" : state.value}
        disabled={disabled || removing}
        inputMode={spec.kind === "number" ? "numeric" : undefined}
        spellCheck={false}
        autoComplete="off"
        placeholder={removing ? "Tag will be deleted" : mixed ? "Multiple values" : (PLACEHOLDER[spec.key] ?? "")}
        aria-invalid={showError}
        aria-describedby={showError ? `${id}-err` : undefined}
        onChange={(e) => onChange({ mode: "set", value: e.target.value })}
        className={`h-8 w-full rounded-lg border bg-black/25 px-2.5 text-[13px] text-white placeholder:text-white/30 disabled:opacity-60 ${
          showError ? "border-red-400/70" : removing ? "border-red-400/30" : "border-hairline"
        }`}
      />
      {showError && (
        <p id={`${id}-err`} role="alert" className="mt-1 text-[11.5px] text-red-300">
          {error}
        </p>
      )}
    </div>
  );
}

function ResultView({ result, byId, onDone }: { result: BatchTagsResponse; byId: Map<number, Track>; onDone: () => void }) {
  const failures = result.results.filter((r) => !r.ok);
  return (
    <>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4" aria-live="polite">
        <div className="flex items-center gap-2 text-[13px] text-white">
          <CheckCircle2 size={16} className="text-emerald-300" />
          <span className="tabular-nums">
            Updated {formatCount(result.updated)} of {formatCount(result.results.length)} files.
          </span>
        </div>
        <ul className="space-y-1.5">
          {failures.map((f) => {
            const track = byId.get(f.track_id);
            const readOnly = isReadOnlyError(f.error) || (track ? isCaf(track) : false);
            return (
              <li
                key={f.track_id}
                role="alert"
                className={`flex gap-2 rounded-lg border p-2.5 text-[12px] leading-snug ${
                  readOnly ? "border-amber-400/25 bg-amber-400/10 text-amber-200" : "border-red-400/25 bg-red-500/10 text-red-200"
                }`}
              >
                {readOnly ? <AlertTriangle size={14} className="mt-0.5 shrink-0" /> : <XCircle size={14} className="mt-0.5 shrink-0" />}
                <div className="min-w-0">
                  <div className="truncate font-medium">{track ? trackTitle(track) : `Track ${f.track_id}`}</div>
                  <div className="opacity-90">{readOnly ? `Read-only container. ${f.error ?? ""}` : (f.error ?? "Unknown error")}</div>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
      <footer className="flex justify-end border-t border-hairline px-5 py-3.5">
        <button
          type="button"
          onClick={onDone}
          className="h-8 rounded-lg bg-accent px-5 text-[13px] font-semibold text-white transition hover:brightness-110 active:scale-[0.98]"
        >
          Done
        </button>
      </footer>
    </>
  );
}
