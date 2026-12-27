import { Activity, AudioLines, FolderSearch, Heart, History, ListMusic, RotateCcw, Settings, SlidersHorizontal, Users, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatSampleRate } from "../lib/format";
import { BIT_DEPTH_OPTIONS, CODEC_OPTIONS, isFacetActive, MAX_DR, SAMPLE_RATE_OPTIONS } from "../lib/query";
import { useUi, type Panel } from "../state/ui";
import { useLibrary } from "../state/library";
import { Collections } from "./Collections";
import { ScannerCard } from "./ScannerCard";
import { Slider } from "./Slider";

function toggle<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`h-7 rounded-lg px-2.5 text-[12px] font-medium tabular-nums transition active:scale-95 ${
        active ? "bg-white text-black" : "bg-white/[0.06] text-white/70 hover:bg-white/[0.11] hover:text-white"
      }`}
    >
      {children}
    </button>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="min-w-0 border-0 p-0">
      <legend className="mb-2 p-0 text-[12px] font-medium text-white/45">{title}</legend>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </fieldset>
  );
}

function MinDr() {
  const minDr = useUi((s) => s.facets.minDr);
  const setFacets = useUi((s) => s.setFacets);
  const [draft, setDraft] = useState<number | null>(null);
  const shown = draft ?? minDr;
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between text-[12px]">
        <span className="font-medium text-white/45">Minimum DR score</span>
        <span className="text-white/85 tabular-nums">{shown === 0 ? "Any" : `DR${shown}+`}</span>
      </div>
      <Slider
        label="Minimum DR score"
        min={0}
        max={MAX_DR}
        step={1}
        value={minDr}
        valueText={shown === 0 ? "Any" : `DR ${shown} or higher`}
        onChange={setDraft}
        onCommit={(v) => {
          setDraft(null);
          if (v !== minDr) setFacets({ minDr: v });
        }}
      />
    </div>
  );
}

function Filters() {
  const facets = useUi((s) => s.facets);
  const setFacets = useUi((s) => s.setFacets);
  const resetFacets = useUi((s) => s.resetFacets);
  return (
    <section aria-label="Filters" className="space-y-4">
      <header className="flex h-6 items-center justify-between">
        <h2 className="text-[14px] font-semibold">Filters</h2>
        {isFacetActive(facets) && (
          <button type="button" onClick={resetFacets} className="inline-flex items-center gap-1 text-[12px] text-white/60 hover:text-white">
            <RotateCcw size={11} /> Reset
          </button>
        )}
      </header>
      <Group title="Codec">
        {CODEC_OPTIONS.map((c) => (
          <Chip key={c} active={facets.codecs.includes(c)} onClick={() => setFacets({ codecs: toggle(facets.codecs, c) })}>
            {c}
          </Chip>
        ))}
      </Group>
      <Group title="Sample rate">
        {SAMPLE_RATE_OPTIONS.map((r) => (
          <Chip key={r} active={facets.sampleRates.includes(r)} onClick={() => setFacets({ sampleRates: toggle(facets.sampleRates, r) })}>
            {formatSampleRate(r)}
          </Chip>
        ))}
      </Group>
      <Group title="Bit depth">
        {BIT_DEPTH_OPTIONS.map((b) => (
          <Chip key={b} active={facets.bitDepths.includes(b)} onClick={() => setFacets({ bitDepths: toggle(facets.bitDepths, b) })}>
            {b}-bit
          </Chip>
        ))}
      </Group>
      <MinDr />
    </section>
  );
}

function RailButton({
  icon: Icon,
  label,
  active,
  dot,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  active: boolean;
  dot?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-expanded={active}
      title={label}
      className={`relative grid size-11 place-items-center rounded-xl transition active:scale-95 ${
        active ? "bg-white/[0.12] text-white" : "text-white/60 hover:bg-white/[0.06] hover:text-white"
      }`}
    >
      <Icon size={19} strokeWidth={2} />
      {dot && <span className="absolute top-2.5 right-2.5 size-1.5 rounded-full bg-white" aria-hidden />}
    </button>
  );
}

/** Slim left rail: brand mark, library filters and the folder scanner, each in a popover. */
export function Rail() {
  const panel = useUi((s) => s.panel);
  const setPanel = useUi((s) => s.setPanel);
  const filtered = useUi((s) => isFacetActive(s.facets));
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!panel) return;
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setPanel(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPanel(null);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [panel, setPanel]);

  const collection = panel === "scan" || panel === "filters" ? null : panel;
  const hasCatalog = useLibrary((s) => s.catalog !== null);
  useEffect(() => {
    if (!collection || hasCatalog) return;
    const ui = useUi.getState();
    if (filtered) ui.resetFacets();
    if (ui.section === "hires" || ui.section === "flagged") ui.setSection("all");
  }, [collection, filtered, hasCatalog]);

  const flip = (p: Panel) => setPanel(panel === p ? null : p);

  return (
    <div ref={ref} className="relative z-40 flex shrink-0 py-3 pl-3">
      <nav aria-label="Tools" className="flex w-[64px] flex-col items-center gap-1 rounded-[20px] bg-surface py-3">
        <div className="mb-3 grid size-10 place-items-center rounded-xl bg-white text-black" title="Lossless Studio">
          <AudioLines size={19} strokeWidth={2.5} />
        </div>
        <RailButton icon={Heart} label="Favorites" active={panel === "Favorites"} onClick={() => flip("Favorites")} />
        <RailButton icon={ListMusic} label="Playlists" active={panel === "Playlists"} onClick={() => flip("Playlists")} />
        <RailButton icon={Users} label="Artists" active={panel === "Artists"} onClick={() => flip("Artists")} />
        <RailButton icon={History} label="Listening history" active={panel === "History"} onClick={() => flip("History")} />
        <RailButton icon={Activity} label="Library Health" active={panel === "Library Health"} onClick={() => flip("Library Health")} />
        <RailButton icon={SlidersHorizontal} label="Filters" active={panel === "filters"} dot={filtered} onClick={() => flip("filters")} />
        <RailButton icon={FolderSearch} label="Folder scanner" active={panel === "scan"} onClick={() => flip("scan")} />
        <div className="mt-auto">
          <RailButton icon={Settings} label="Settings" active={false} onClick={() => useUi.getState().setSettingsOpen(true)} />
        </div>
      </nav>
      {collection ? (
        <Collections title={collection} close={() => setPanel(null)} />
      ) : panel && (
        <div
          className="absolute top-3 left-[88px] w-[300px] rounded-[20px] bg-raised p-4 shadow-2xl shadow-black/60 ring-1 ring-white/[0.06] [animation:pop-in_0.16s_ease-out]"
          role="dialog"
          aria-label={panel === "filters" ? "Filters" : "Folder scanner"}
        >
          {panel === "filters" ? <Filters /> : <ScannerCard />}
        </div>
      )}
    </div>
  );
}
