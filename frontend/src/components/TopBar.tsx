import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  GitCompareArrows,
  LayoutGrid,
  List,
  Pencil,
  Search,
  X,
} from "lucide-react";
import { formatCount } from "../lib/format";
import { SECTION_TITLE, SORT_OPTIONS, type SortKey } from "../lib/query";
import { useLibrary } from "../state/library";
import { usePlayer } from "../state/player";
import { toast } from "../state/toasts";
import { useUi } from "../state/ui";

interface TopBarProps {
  /** Rows currently shown (after search and album filter). */
  shown: number;
  /** Albums currently shown, used when the grid view is active. */
  albumCount: number;
}

export function TopBar({ shown, albumCount }: TopBarProps) {
  const section = useUi((s) => s.section);
  const view = useUi((s) => s.view);
  const setView = useUi((s) => s.setView);
  const search = useUi((s) => s.search);
  const setSearch = useUi((s) => s.setSearch);
  const sort = useUi((s) => s.sort);
  const setSort = useUi((s) => s.setSort);
  const album = useUi((s) => s.albumFilter);
  const openAlbum = useUi((s) => s.openAlbum);
  const selection = useUi((s) => s.selection);
  const clearSelection = useUi((s) => s.clearSelection);
  const setBatchOpen = useUi((s) => s.setBatchOpen);
  const phase = useLibrary((s) => s.phase);
  const loaded = useLibrary((s) => s.items.length);
  const total = useLibrary((s) => s.total);
  const items = useLibrary((s) => s.items);
  const compare = usePlayer((s) => s.compare);

  const loading = phase === "loading";
  const count = view === "albums" && !album ? `${formatCount(albumCount)} albums` : `${formatCount(shown)} tracks`;
  const subtitle = loading
    ? `Loading ${formatCount(loaded)}${total > loaded ? ` of ${formatCount(total)}` : ""}…`
    : count + (search.trim() ? ` matching “${search.trim()}”` : "");

  const canCompare = selection.size === 2;
  const startCompare = () => {
    const picked = items.filter((t) => selection.has(t.id));
    if (picked.length !== 2) return;
    compare(picked[0]!, picked[1]!);
    clearSelection();
    toast.info("Comparing Deck A and Deck B, loudness-matched.");
  };

  return (
    <header className="sticky top-0 z-20 shrink-0 border-b border-hairline bg-chrome/80 backdrop-blur-xl">
      <div className="flex h-16 items-center gap-3 px-5">
        {album && (
          <button
            type="button"
            onClick={() => openAlbum(null)}
            aria-label="Back to albums"
            className="grid size-7 shrink-0 place-items-center rounded-full bg-white/10 text-white/80 transition hover:bg-white/20"
          >
            <ArrowLeft size={15} />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[22px] leading-7 font-bold tracking-tight text-white">
            {album ? album.title : SECTION_TITLE[section]}
          </h2>
          <p className="truncate text-[12px] text-white/50 tabular-nums" aria-live="polite">
            {subtitle}
          </p>
        </div>

        <label className="relative block w-64 shrink">
          <span className="sr-only">Search library</span>
          <Search size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-white/45" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search title, artist, album"
            spellCheck={false}
            autoComplete="off"
            className="h-8 w-full rounded-lg border border-hairline bg-white/[0.07] pr-7 pl-8 text-[13px] text-white placeholder:text-white/35 focus:bg-white/10 [&::-webkit-search-cancel-button]:hidden"
          />
          {search && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => setSearch("")}
              className="absolute top-1/2 right-1.5 grid size-5 -translate-y-1/2 place-items-center rounded-full text-white/50 hover:text-white"
            >
              <X size={13} />
            </button>
          )}
        </label>

        <div className="flex items-center gap-1">
          <label className="sr-only" htmlFor="sort-key">
            Sort by
          </label>
          <select
            id="sort-key"
            value={sort.key}
            onChange={(e) => setSort({ ...sort, key: e.target.value as SortKey })}
            className="h-8 rounded-lg border border-hairline bg-white/[0.07] px-2 text-[12px] text-white/85 hover:bg-white/10"
          >
            {SORT_OPTIONS.map((o) => (
              <option key={o.key} value={o.key} className="bg-[#2c2c2e]">
                {o.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => setSort({ ...sort, order: sort.order === "asc" ? "desc" : "asc" })}
            aria-label={sort.order === "asc" ? "Ascending. Switch to descending" : "Descending. Switch to ascending"}
            className="grid size-8 place-items-center rounded-lg border border-hairline bg-white/[0.07] text-white/80 transition hover:bg-white/10"
          >
            {sort.order === "asc" ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
          </button>
        </div>

        <div role="group" aria-label="View" className="flex rounded-lg border border-hairline bg-white/[0.07] p-0.5">
          {(
            [
              ["albums", LayoutGrid, "Album grid"],
              ["list", List, "Track list"],
            ] as const
          ).map(([v, Icon, label]) => (
            <button
              key={v}
              type="button"
              aria-label={label}
              aria-pressed={view === v}
              onClick={() => setView(v)}
              className={`grid h-7 w-8 place-items-center rounded-md transition ${
                view === v ? "bg-white/20 text-white shadow-sm" : "text-white/55 hover:text-white"
              }`}
            >
              <Icon size={15} />
            </button>
          ))}
        </div>
      </div>

      {selection.size > 0 && (
        <div className="flex h-11 items-center gap-2 border-t border-hairline bg-accent/10 px-5" role="toolbar" aria-label="Batch actions">
          <span className="text-[13px] font-medium text-white tabular-nums">{formatCount(selection.size)} selected</span>
          <span className="mx-1 h-4 w-px bg-white/15" />
          <button
            type="button"
            onClick={() => setBatchOpen(true)}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-3 text-[12px] font-semibold text-white transition hover:brightness-110 active:scale-95"
          >
            <Pencil size={13} /> Edit Metadata
          </button>
          <button
            type="button"
            disabled={!canCompare}
            onClick={startCompare}
            title={canCompare ? "Compare the two selected files as Deck A and Deck B" : "Select exactly two files to compare"}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-white/10 px-3 text-[12px] font-medium text-white transition enabled:hover:bg-white/20 enabled:active:scale-95 disabled:opacity-40"
          >
            <GitCompareArrows size={13} /> Compare A/B
          </button>
          <button
            type="button"
            onClick={clearSelection}
            className="ml-auto inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12px] text-white/70 transition hover:text-white"
          >
            <X size={13} /> Clear
          </button>
        </div>
      )}
    </header>
  );
}
