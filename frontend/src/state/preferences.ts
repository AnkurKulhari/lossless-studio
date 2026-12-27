import { create } from "zustand";
import { toast } from "./toasts";

const key = "lossless-studio.preferences.v1";
const defaults = {
  restoreSession: true,
  recordHistory: true,
  animatedBackground: true,
  automaticArtwork: true,
};
export type Preference = keyof typeof defaults;

function readPreferences() {
  const values = { ...defaults };
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    for (const name of Object.keys(values) as Preference[]) {
      if (typeof saved[name] === "boolean") values[name] = saved[name];
    }
  } catch (err) {
    toast.error("Could not read settings. " + String(err));
  }
  return values;
}

export const usePreferences = create<typeof defaults>(() => readPreferences());

export function setPreference(name: Preference, enabled: boolean) {
  const next = { ...usePreferences.getState(), [name]: enabled };
  try {
    localStorage.setItem(key, JSON.stringify(next));
    usePreferences.setState(next);
  } catch (err) {
    toast.error("Could not save settings. " + String(err));
  }
}
