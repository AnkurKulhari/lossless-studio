import { useEffect } from "react";
import { connectMedia } from "./audio/media";
import { engine } from "./audio/engine";
import { ABPanel } from "./components/ABPanel";
import { BatchEditModal } from "./components/BatchEditModal";
import { InspectorDrawer } from "./components/InspectorDrawer";
import { Library } from "./components/Library";
import { NowPlaying } from "./components/NowPlaying";
import { Rail } from "./components/Rail";
import { Settings } from "./components/Settings";
import { Toasts } from "./components/Toasts";
import { Transport } from "./components/Transport";
import { connectHistory } from "./state/history";
import { useLibrary } from "./state/library";
import { usePlayer } from "./state/player";
import { connectSession } from "./state/session";
import { useUi } from "./state/ui";

/** Reload the library whenever the server-side query (section, facets, sort) changes. */
function useLibraryQuery() {
  useEffect(() => {
    const { reload } = useLibrary.getState();
    void reload();
    // Update data in the same event as navigation, before React mounts the new layout.
    return useUi.subscribe((next, prev) => {
      if (next.section !== prev.section || next.facets !== prev.facets || next.sort !== prev.sort) {
        void reload({ navigate: true });
      }
    });
  }, []);
}

const inTextField = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

/** Space activates focused buttons and sliders itself, so the global handler leaves it to them. */
const handlesSpace = (el: EventTarget | null): boolean =>
  el instanceof HTMLElement && (el.tagName === "BUTTON" || el.getAttribute("role") === "slider");

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        useUi.getState().setSettingsOpen(true);
        return;
      }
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
  const settingsOpen = useUi((s) => s.settingsOpen);
  useEffect(engine.connect, []);
  useEffect(connectSession, []);
  useEffect(connectHistory, []);
  useEffect(connectMedia, []);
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
      {settingsOpen && <Settings />}
    </div>
  );
}
