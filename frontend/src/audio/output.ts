import { create } from "zustand";
import { toast } from "../state/toasts";

export interface OutputSettings {
  uid: string;
  mode: "shared" | "exclusive" | "exact";
  matchRate: boolean;
}

interface Device { uid: string; name: string; rate: number }
export interface AudioStatus {
  generation: number;
  id: number;
  position: number;
  duration: number;
  started: boolean;
  changed: boolean;
  ended: boolean;
  device: string;
  deviceVolume?: number | null;
  rate: number;
  exact: boolean;
  error?: string;
}

const key = "lossless-studio.output.v1";
const defaults: OutputSettings = { uid: "", mode: "shared", matchRate: false };
function readSettings(): OutputSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (saved && typeof saved.uid === "string" && ["shared", "exclusive", "exact"].includes(saved.mode) &&
        typeof saved.matchRate === "boolean") return saved;
  } catch (err) {
    toast.error("Could not read audio settings. " + String(err));
  }
  return defaults;
}

export const useOutput = create<{
  settings: OutputSettings;
  devices: Device[];
  active: Pick<AudioStatus, "device" | "deviceVolume" | "rate" | "exact"> | null;
}>(() => ({ settings: readSettings(), devices: [], active: null }));

export function saveOutput(settings: OutputSettings) {
  try {
    localStorage.setItem(key, JSON.stringify(settings));
    useOutput.setState({ settings });
  } catch (err) {
    toast.error("Could not save audio settings. " + String(err));
  }
}

const bridge = (window as Window & {
  __TAURI_INTERNALS__?: { invoke(command: string, args: object): Promise<void> };
}).__TAURI_INTERNALS__;
export const hasCoreAudio = navigator.platform.startsWith("Mac") && !!bridge?.invoke;

export function audioCommand(action: string, args: object = {}) {
  return bridge!.invoke("audio_command", { request: JSON.stringify({ action, ...args }) });
}

export function connectOutput(receive: (status: AudioStatus) => void, pause: () => void) {
  if (!hasCoreAudio) return;
  const onStatus = (event: Event) => {
    const { detail } = event as CustomEvent<AudioStatus | { devices: Device[] }>;
    if ("devices" in detail) useOutput.setState({ devices: detail.devices });
    else receive(detail);
  };
  const off = useOutput.subscribe((next, prev) => {
    if (next.settings !== prev.settings) pause();
  });
  window.addEventListener("studio-audio", onStatus);
  window.addEventListener("pagehide", pause);
  return () => {
    off();
    window.removeEventListener("studio-audio", onStatus);
    window.removeEventListener("pagehide", pause);
    pause();
  };
}
