import { AlertTriangle, AudioLines, Clock, Disc3, Music, RotateCcw, type LucideIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { formatSampleRate } from "../lib/format";
import {
  BIT_DEPTH_OPTIONS,
  CODEC_OPTIONS,
  isFacetActive,
  MAX_DR,
  SAMPLE_RATE_OPTIONS,
  SECTION_TITLE,
  type Section,
} from "../lib/query";
import { useUi } from "../state/ui";
import { ScannerCard } from "./ScannerCard";
import { Slider } from "./Slider";

const NAV: { section: Section; icon: LucideIcon }[] = [
  { section: "recent", icon: Clock },
  { section: "albums", icon: Disc3 },
  { section: "all", icon: Music },
  { section: "hires", icon: AudioLines },
  { section: "flagged", icon: AlertTriangle },
];

function toggle<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`h-6 rounded-md border px-2 text-[11px] font-medium tabular-nums transition active:scale-95 ${
        active
          ? "border-accent/60 bg-accent/20 text-white"
          : "border-hairline bg-white/[0.04] text-white/65 hover:bg-white/[0.09]"
      }`}
    >
      {children}
    </button>
  );
}

function FacetGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="min-w-0 border-0 p-0">
      <legend className="mb-1.5 p-0 text-[11px] font-medium text-white/45">{title}</legend>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </fieldset>
  );
}

function MinDrSlider() {
  const minDr = useUi((s) => s.facets.minDr);
  const setFacets = useUi((s) => s.setFacets);
  const [draft, setDraft] = useState<number | null>(null);
  const shown = draft ?? minDr;
  return (
    <div>
      <div className="mb-0.5 flex items-baseline justify-between text-[11px]">
        <span className="font-medium text-white/45">Min DR Score</span>
        <span className="text-white/80 tabular-nums">{shown === 0 ? "Any" : `DR${shown}+`}</span>
      </div>
      <Slider
        label="Minimum DR score"
        min={0}
        max={MAX_DR}
        step={1}
        value={minDr}
        valueText={shown === 0 ? "Any" : `DR ${shown} or higher`}
        fillClassName="bg-accent"
        onChange={setDraft}
        onCommit={(v) => {
          setDraft(null);
          if (v !== minDr) setFacets({ minDr: v });
        }}
      />
    </div>
  );
}

export function Sidebar() {
  const section = useUi((s) => s.section);
  const setSection = useUi((s) => s.setSection);
  const facets = useUi((s) => s.facets);
  const setFacets = useUi((s) => s.setFacets);
  const resetFacets = useUi((s) => s.resetFacets);

  return (
    <aside className="flex h-full w-60 shrink-0 flex-col border-r border-hairline bg-chrome/80 backdrop-blur-xl">
      <div className="px-4 pt-5 pb-3">
        <h1 className="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-white">
          <span className="grid size-6 place-items-center rounded-md bg-accent">
            <AudioLines size={14} strokeWidth={2.5} />
          </span>
          Lossless Studio
        </h1>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-2">
        <nav aria-label="Library">
          <h2 className="px-2 pb-1 text-[11px] font-semibold tracking-wide text-white/40 uppercase">Library</h2>
          <ul className="space-y-0.5">
            {NAV.map(({ section: s, icon: Icon }) => {
              const active = s === section;
              return (
                <li key={s}>
                  <button
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => setSection(s)}
                    className={`flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-[13px] transition ${
                      active ? "bg-white/[0.12] text-white" : "text-white/80 hover:bg-white/[0.06]"
                    }`}
                  >
                    <Icon size={16} strokeWidth={2} className={active ? "text-accent" : "text-accent/80"} />
                    {SECTION_TITLE[s]}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <section aria-label="Audiophile filters" className="mt-5 space-y-3.5 px-2">
          <div className="flex items-center justify-between">
            <h2 className="text-[11px] font-semibold tracking-wide text-white/40 uppercase">Audiophile Filters</h2>
            {isFacetActive(facets) && (
              <button
                type="button"
                onClick={resetFacets}
                className="inline-flex items-center gap-1 text-[11px] text-accent hover:brightness-125"
              >
                <RotateCcw size={10} /> Reset
              </button>
            )}
          </div>

          <FacetGroup title="Codec">
            {CODEC_OPTIONS.map((c) => (
              <Chip key={c} active={facets.codecs.includes(c)} onClick={() => setFacets({ codecs: toggle(facets.codecs, c) })}>
                {c}
              </Chip>
            ))}
          </FacetGroup>

          <FacetGroup title="Sample Rate">
            {SAMPLE_RATE_OPTIONS.map((r) => (
              <Chip
                key={r}
                active={facets.sampleRates.includes(r)}
                onClick={() => setFacets({ sampleRates: toggle(facets.sampleRates, r) })}
              >
                {formatSampleRate(r)}
              </Chip>
            ))}
          </FacetGroup>

          <FacetGroup title="Bit Depth">
            {BIT_DEPTH_OPTIONS.map((b) => (
              <Chip key={b} active={facets.bitDepths.includes(b)} onClick={() => setFacets({ bitDepths: toggle(facets.bitDepths, b) })}>
                {b}-bit
              </Chip>
            ))}
          </FacetGroup>

          <MinDrSlider />
        </section>
      </div>

      <div className="p-2.5">
        <ScannerCard />
      </div>
    </aside>
  );
}
