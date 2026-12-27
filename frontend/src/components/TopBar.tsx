import { TrackActions } from "./TrackActions";
import { ArrowDownWideNarrow, ArrowLeft, ArrowUpNarrowWide, Check, GitCompareArrows, LayoutGrid, List, Pencil, Play, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatCount } from "../lib/format";
import { SECTION_TITLE, SORT_OPTIONS, type Section } from "../lib/query";
import { trackArtist, trackTitle } from "../lib/quality";
import { useLibrary, type LibTrack } from "../state/library";
import { usePlayer } from "../state/player";
import { toast } from "../state/toasts";
import { useUi } from "../state/ui";
import { Cover } from "./Cover";
import { GlideTabs } from "./GlideTabs";

const TABS: { section: Section; label: string }[] = [
  { section: "recent", label: "Recent" },
  { section: "albums", label: "Albums" },
  { section: "all", label: "Songs" },
  { section: "hires", label: "Hi-Res" },
  { section: "flagged", label: "Flagged" },
];

const TOOL = "grid size-10 place-items-center rounded-xl bg-surface text-white/75 transition hover:bg-raised hover:text-white active:scale-95";

function useDismiss(open: boolean, close: () => void, ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && close();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, close, ref]);
}

// ---------------------------------------------------------------------------
// Search: an icon button that expands into a field, with quick results
// ---------------------------------------------------------------------------

function SearchBox({ results }: { results: LibTrack[] }) {
  const search = useUi((s) => s.search);
  const setSearch = useUi((s) => s.setSearch);
  const playTracks = usePlayer((s) => s.playTracks);
  const [expanded, setExpanded] = useState(search !== "");
  const [focused, setFocused] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const close = useMemo(() => () => setFocused(false), []);
  useDismiss(focused, close, box);

  const q = search.trim();
  const top = results.slice(0, 8);
  // When every quick result is by one artist whose name matches the query, offer that artist.
  const artist = useMemo(() => {
    if (!q || top.length === 0) return null;
    const name = trackArtist(top[0]!);
    if (!name.toLowerCase().includes(q.toLowerCase())) return null;
    return top.every((t) => trackArtist(t) === name) ? { name, albumId: top[0]!.album_id } : null;
  }, [q, top]);

  const expand = () => {
    setExpanded(true);
    // The input is always mounted, so it can take focus in the same click.
    input.current?.focus({ preventScroll: true });
  };
  const collapse = () => {
    setSearch("");
    setExpanded(false);
    setFocused(false);
    input.current?.blur();
  };

  return (
    <div
      ref={box}
      className={`relative ${expanded ? "w-[min(340px,30vw)] min-w-[220px]" : "w-10 min-w-10"} transition-[width,min-width] duration-[420ms] ease-[cubic-bezier(0.32,0.72,0,1)]`}
    >
      <div className={`relative h-10 overflow-hidden rounded-xl transition-colors duration-200 ${expanded && focused ? "bg-raised" : "bg-surface"}`}>
        {/* The icon starts centred in the 40 px button and slides to its spot inside the field. */}
        <Search
          size={17}
          aria-hidden
          className={`pointer-events-none absolute top-1/2 left-0 -translate-y-1/2 transition-[translate,color] duration-[420ms] ease-[cubic-bezier(0.32,0.72,0,1)] ${
            expanded ? "translate-x-3.5 text-white/45" : "translate-x-[11.5px] text-white/75"
          }`}
        />
        <input
          ref={input}
          type="search"
          value={search}
          tabIndex={expanded ? 0 : -1}
          aria-label="Search library"
          onChange={(e) => setSearch(e.target.value)}
          onFocus={() => {
            setExpanded(true);
            setFocused(true);
          }}
          onBlur={() => !search && setExpanded(false)}
          onKeyDown={(e) => e.key === "Escape" && !search && collapse()}
          placeholder="Search"
          spellCheck={false}
          autoComplete="off"
          className={`absolute inset-0 h-full w-full bg-transparent pr-9 pl-10 text-[14px] text-white placeholder:text-white/40 [&::-webkit-search-cancel-button]:hidden ${
            expanded
              ? "translate-x-0 opacity-100 transition-[opacity,translate] delay-100 duration-300 ease-out"
              : "pointer-events-none -translate-x-1.5 opacity-0 transition-[opacity,translate] duration-150"
          }`}
        />
        <button
          type="button"
          aria-label="Clear and close search"
          tabIndex={expanded ? 0 : -1}
          onMouseDown={(e) => e.preventDefault()}
          onClick={collapse}
          className={`absolute top-1/2 right-2 grid size-6 -translate-y-1/2 place-items-center rounded-full text-white/55 hover:text-white ${
            expanded
              ? "scale-100 opacity-100 transition-[opacity,scale] delay-150 duration-200 ease-out"
              : "pointer-events-none scale-50 opacity-0 transition-[opacity,scale] duration-100"
          }`}
        >
          <X size={15} />
        </button>
        {!expanded && (
          <button type="button" aria-label="Search" title="Search" onClick={expand} className="absolute inset-0 rounded-xl transition hover:bg-white/[0.06] active:scale-95" />
        )}
      </div>
      {focused && q && (
        <div className="absolute top-12 left-0 z-50 w-full overflow-hidden rounded-[18px] bg-raised p-2 shadow-2xl shadow-black/60 ring-1 ring-white/[0.06] [animation:pop-in_0.14s_ease-out]">
          {artist && (
            <div className="mb-1 flex items-center gap-3 rounded-[14px] bg-white/[0.06] p-2.5">
              <Cover albumId={artist.albumId} className="size-14" iconSize={18} rounded="rounded-xl" />
              <button type="button" aria-label={"View artist " + artist.name}
                className="min-w-0 flex-1 truncate text-left text-[14px] font-semibold hover:underline"
                onClick={() => { collapse(); useUi.getState().setPanel("Artists", artist.name); }}>
                {artist.name}
              </button>
              <button
                type="button"
                onClick={() => {
                  playTracks(results.filter((t) => trackArtist(t) === artist.name), 0);
                  setFocused(false);
                }}
                className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-white/10 px-3 text-[13px] font-medium hover:bg-white/15"
              >
                <Play size={13} fill="currentColor" /> Play all
              </button>
            </div>
          )}
          {top.length === 0 ? (
            <p className="px-2 py-3 text-[13px] text-white/50">No matches for “{q}”.</p>
          ) : (
            <ul>
              {top.map((t, i) => (
                <li key={t.id}>
                  <button
                    type="button"
                    onClick={() => {
                      playTracks(top, i);
                      setFocused(false);
                    }}
                    className="group flex w-full items-center gap-3 rounded-xl px-2 py-1.5 text-left hover:bg-white/[0.06]"
                  >
                    <span className="relative">
                      <Cover albumId={t.album_id} className="size-10" iconSize={14} rounded="rounded-lg" />
                      <span className="absolute inset-0 grid place-items-center rounded-lg bg-black/50 opacity-0 transition group-hover:opacity-100">
                        <Play size={13} fill="currentColor" />
                      </span>
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-[13px] text-white">{trackTitle(t)}</span>
                      <span className="block truncate text-[12px] text-white/50">{trackArtist(t)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {results.length > top.length && (
            <p className="px-2 pt-1 pb-1 text-[11.5px] text-white/40">{formatCount(results.length)} matches are shown in the library below.</p>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sort menu
// ---------------------------------------------------------------------------

function SortMenu() {
  const sort = useUi((s) => s.sort);
  const setSort = useUi((s) => s.setSort);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useMemo(() => () => setOpen(false), []);
  useDismiss(open, close, ref);
  const Icon = sort.order === "asc" ? ArrowUpNarrowWide : ArrowDownWideNarrow;
  return (
    <div ref={ref} className="relative">
      <button type="button" aria-label="Sort" aria-expanded={open} title="Sort" className={TOOL} onClick={() => setOpen(!open)}>
        <Icon size={17} />
      </button>
      {open && (
        <div className="absolute top-12 right-0 z-50 w-56 rounded-[18px] bg-raised p-1.5 shadow-2xl shadow-black/60 ring-1 ring-white/[0.06] [animation:pop-in_0.14s_ease-out]">
          <div role="menu" aria-label="Sort by">
            {SORT_OPTIONS.map((o) => (
              <button
                key={o.key}
                role="menuitemradio"
                aria-checked={sort.key === o.key}
                type="button"
                onClick={() => setSort({ ...sort, key: o.key })}
                className="flex h-8 w-full items-center justify-between rounded-lg px-2.5 text-left text-[13px] text-white/85 hover:bg-white/[0.07]"
              >
                {o.label}
                {sort.key === o.key && <Check size={14} />}
              </button>
            ))}
          </div>
          <div className="mt-1.5 border-t border-hairline pt-1.5">
            <GlideTabs
              mode="toggle"
              ariaLabel="Sort direction"
              items={[
                { key: "asc", label: "Ascending" },
                { key: "desc", label: "Descending" },
              ]}
              value={sort.order}
              onChange={(order) => setSort({ ...sort, order })}
              className="gap-1"
              itemClassName="h-8 flex-1 rounded-lg text-[12.5px] font-medium"
              pillClassName="rounded-lg bg-white"
              activeClassName="text-black"
              inactiveClassName="text-white/70 hover:text-white"
              radius={8}
            />
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Top bar
// ---------------------------------------------------------------------------

interface TopBarProps {
  /** Rows currently shown (after search and album filter). */
  shown: number;
  /** Albums currently shown, used when the grid view is active. */
  albumCount: number;
  /** Tracks matching the search, for the quick results. */
  results: LibTrack[];
}

export function TopBar({ shown, albumCount, results }: TopBarProps) {
  const section = useUi((s) => s.section);
  const setSection = useUi((s) => s.setSection);
  const view = useUi((s) => s.view);
  const setView = useUi((s) => s.setView);
  const search = useUi((s) => s.search);
  const album = useUi((s) => s.albumFilter);
  const openAlbum = useUi((s) => s.openAlbum);
  const selection = useUi((s) => s.selection);
  const clearSelection = useUi((s) => s.clearSelection);
  const setBatchOpen = useUi((s) => s.setBatchOpen);
  const phase = useLibrary((s) => s.phase);
  const total = useLibrary((s) => s.total);
  const items = useLibrary((s) => s.items);
  const compare = usePlayer((s) => s.compare);

  const loading = phase === "idle" || (phase === "loading" && (!items.length || items.length < total));
  const count = view === "albums" && !album ? `${formatCount(albumCount)} albums` : `${formatCount(shown)} tracks`;
  const subtitle = loading
    ? (total ? `Loading ${formatCount(items.length)} of ${formatCount(total)} tracks…` : "Loading…")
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
    <header className="z-30 shrink-0">
      <div className="grid h-16 grid-cols-[1fr_auto_1fr] items-center gap-3 px-6 pt-3">
        <div className="flex min-w-0 items-center">
          <SearchBox results={results} />
        </div>
        <GlideTabs
          mode="nav"
          ariaLabel="Library sections"
          items={TABS.map(({ section: s, label }) => ({ key: s, label, title: SECTION_TITLE[s] }))}
          value={album ? null : section}
          onChange={setSection}
          className="rounded-[14px] bg-surface p-1"
          itemClassName="h-8 rounded-[10px] px-4 text-[13px] font-medium"
          pillClassName="rounded-[10px] bg-white shadow-sm"
          activeClassName="text-black"
          inactiveClassName="text-white/65 hover:text-white"
          radius={10}
        />
        <div className="flex items-center justify-end gap-2">
          <SortMenu />
          <GlideTabs
            mode="toggle"
            ariaLabel="View"
            items={[
              { key: "albums", label: <LayoutGrid size={16} />, ariaLabel: "Album grid", title: "Album grid" },
              { key: "list", label: <List size={16} />, ariaLabel: "Track list", title: "Track list" },
            ]}
            value={view}
            onChange={setView}
            className="rounded-xl bg-surface p-1"
            itemClassName="size-8 rounded-lg"
            pillClassName="rounded-lg bg-white/[0.14]"
            activeClassName="text-white"
            inactiveClassName="text-white/50 hover:text-white"
            radius={8}
          />
        </div>
      </div>

      <div className="flex items-end gap-3 px-6 pt-5 pb-3">
        {album && (
          <button
            type="button"
            onClick={() => openAlbum(null)}
            aria-label="Back to albums"
            className="mb-1 grid size-8 shrink-0 place-items-center rounded-full bg-surface text-white/80 transition hover:bg-raised"
          >
            <ArrowLeft size={16} />
          </button>
        )}
        <div className="min-w-0">
          <h1 className="truncate text-[26px] leading-8 font-bold tracking-tight">{album ? album.title : SECTION_TITLE[section]}</h1>
          <p className="truncate text-[13px] text-white/45 tabular-nums" aria-live="polite">
            {subtitle}
          </p>
        </div>
      </div>

      {selection.size > 0 && (
        <div role="toolbar" aria-label="Batch actions" className="mx-6 mb-2 flex h-12 items-center gap-2 rounded-2xl bg-surface px-3">
          <span className="px-1 text-[13px] font-medium tabular-nums">{formatCount(selection.size)} selected</span>
          <TrackActions tracks={items.filter((t) => selection.has(t.id))} label="selected tracks" />
          <span className="mx-1 h-4 w-px bg-white/10" />
          <button
            type="button"
            onClick={() => setBatchOpen(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-white px-3 text-[12.5px] font-semibold text-black transition hover:bg-white/90 active:scale-95"
          >
            <Pencil size={13} /> Edit metadata
          </button>
          <button
            type="button"
            disabled={!canCompare}
            onClick={startCompare}
            title={canCompare ? "Compare the two selected files as Deck A and Deck B" : "Select exactly two files to compare"}
            className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-white/[0.08] px-3 text-[12.5px] font-medium transition enabled:hover:bg-white/[0.14] enabled:active:scale-95 disabled:opacity-40"
          >
            <GitCompareArrows size={13} /> Compare A/B
          </button>
          <button
            type="button"
            onClick={clearSelection}
            className="ml-auto inline-flex h-8 items-center gap-1 rounded-xl px-2.5 text-[12.5px] text-white/60 transition hover:text-white"
          >
            <X size={13} /> Clear
          </button>
        </div>
      )}
    </header>
  );
}
