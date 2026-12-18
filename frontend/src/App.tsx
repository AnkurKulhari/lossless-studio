import { useEffect } from "react";
import { engine } from "./audio/engine";
import { ABPanel } from "./components/ABPanel";
import { BatchEditModal } from "./components/BatchEditModal";
import { InspectorDrawer } from "./components/InspectorDrawer";
import { Library } from "./components/Library";
import { NowPlaying } from "./components/NowPlaying";
import { Rail } from "./components/Rail";
import { Toasts } from "./components/Toasts";
import { Transport } from "./components/Transport";
import { useLibrary } from "./state/library";
import { usePlayer } from "./state/player";
import { useUi } from "./state/ui";

const FACET_DEBOUNCE_MS = 150;

/** Reload the library whenever the server-side query (section, facets, sort) changes. */
function useLibraryQuery() {
  const section = useUi((s) => s.section);
  const facets = useUi((s) => s.facets);
  const sort = useUi((s) => s.sort);
  const reload = useLibrary((s) => s.reload);
  useEffect(() => {
    const id = setTimeout(() => void reload(), FACET_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [section, facets, sort, reload]);
}

const inTextField = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

/** Space activates focused buttons and sliders itself, so the global handler leaves it to them. */
const handlesSpace = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement && (el.tagName === "BUTTON" || el.getAttribute("role") === "slider");

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || inTextField(e.target)) return;
      const player = usePlayer.getState();
      if (e.code === "Space" && !handlesSpace(e.target)) {
        e.preventDefault();
        player.togglePlay();
      } else if (/^[ab]$/i.test(e.key) && engine.getState().mode === "compare") {
        e.preventDefault();
        player.selectDeck(e.key.toUpperCase() as "A" | "B");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

export default function App() {
  useLibraryQuery();
  useShortcuts();
  return (
    <div className="app-backdrop flex h-full text-white">
      {/* Drag handle for the desktop app's overlay title bar (see index.css); absent in browsers. */}
      <div data-tauri-drag-region className="tauri-drag fixed inset-x-0 top-0 z-30 hidden h-8" />
      <Rail />
      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <Library />
        <InspectorDrawer />
        <ABPanel />
        <Transport />
        <Toasts />
      </main>
      <BatchEditModal />
      <NowPlaying />
    </div>
  );
}
