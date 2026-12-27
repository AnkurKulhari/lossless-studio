import { RefreshCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useEngine } from "../audio/hooks";
import { engine } from "../audio/engine";
import { audioCommand, hasCoreAudio, saveOutput, useOutput, type OutputSettings } from "../audio/output";
import { formatSampleRate } from "../lib/format";
import { clearHistory, useHistory } from "../state/history";
import { setPreference, usePreferences, type Preference } from "../state/preferences";
import { useUi } from "../state/ui";
import { Slider } from "./Slider";

const options: [Preference, string, string][] = [
  ["restoreSession", "Restore playback on launch", "Reopen the last queue and position, paused."],
  ["animatedBackground", "Animate Now Playing", "Follow the album colors. Reduce Motion takes precedence."],
  ["automaticArtwork", "Find missing artwork", "Look up missing covers online and save them to supported music files."],
  ["recordHistory", "Keep listening history", "Store play counts and last played dates on this Mac."],
];

function AudioOutput() {
  const { settings, devices, active } = useOutput();
  const { mode, error, buffering } = useEngine();
  const [failure, setFailure] = useState("");
  const exact = settings.mode === "exact";
  const refresh = () => {
    setFailure("");
    void audioCommand("devices").catch((err) => setFailure("Could not load audio devices. " + String(err)));
  };
  useEffect(refresh, []);
  const select = "min-w-0 max-w-[62%] rounded-lg bg-white/10 px-2 py-1.5 text-xs";
  return (
    <fieldset className="grid gap-3 border-b border-white/10 pb-4 text-sm" disabled={mode === "compare"}>
      <legend className="mb-3 font-semibold">Audio output</legend>
      <div className="flex items-center gap-2">
        <label htmlFor="device" className="flex-1">Device</label>
        <select id="device" className={select} value={settings.uid}
          onChange={(e) => saveOutput({ ...settings, uid: e.target.value })}>
          <option value="">System default</option>
          {settings.uid && !devices.some((d) => d.uid === settings.uid) && <option value={settings.uid}>Unavailable device</option>}
          {devices.map((d) => <option key={d.uid} value={d.uid}>{d.name} · {formatSampleRate(d.rate)}</option>)}
        </select>
        <button type="button" onClick={refresh} aria-label="Refresh audio devices"><RefreshCw size={14} /></button>
      </div>
      <label className="flex items-center justify-between">Playback mode
        <select className={select} value={settings.mode}
          onChange={(e) => saveOutput({ ...settings, mode: e.target.value as OutputSettings["mode"] })}>
          <option value="shared">Shared</option>
          <option value="exclusive">Exclusive</option>
          <option value="exact">Bit-perfect · exclusive</option>
        </select>
      </label>
      {settings.mode === "exclusive" && active?.deviceVolume != null && !buffering && (
        <div className="space-y-1">
          <div className="flex justify-between">
            Mac output volume
            <span className="tabular-nums">{Math.round(active.deviceVolume * 100)}%</span>
          </div>
          <Slider label="Mac output volume" value={active.deviceVolume} step={0.01}
            valueText={`${Math.round(active.deviceVolume * 100)}%`} onChange={engine.setDeviceVolume} />
          <p className="text-xs text-white/60">Adjusts {active.device} independently of player volume.</p>
        </div>
      )}
      <label className="flex items-center justify-between">Match track sample rate
        <input type="checkbox" checked={exact || settings.matchRate} disabled={exact}
          onChange={(e) => saveOutput({ ...settings, matchRate: e.target.checked })} />
      </label>
      <div className="space-y-1 text-xs leading-4 text-white/60">
        {mode === "compare" ? <p>A/B comparison uses the system output with loudness matching.</p> : <>
          <p>Changing output pauses playback. Rate matching temporarily changes the device rate.</p>
          {settings.mode !== "shared" && <p>Exclusive access can silence other apps until you pause.</p>}
          {exact && <p>Requires 100% player volume and a fixed or unity-gain output. For adjustable headphone volume, use Exclusive.</p>}
          {active && !buffering && <p className="text-white">Core Audio · {active.device} · {formatSampleRate(active.rate)}{active.exact && " · Bit-perfect PCM"}</p>}
          {(failure || error) && <p role="alert" className="text-red-300">{failure || error}</p>}
          {exact && error && (
            <button type="button" className="rounded-lg bg-white/10 px-3 py-2 text-white hover:bg-white/15"
              onClick={() => saveOutput({ ...settings, mode: "exclusive", matchRate: true })}>
              Use Exclusive with rate matching
            </button>
          )}
        </>}
      </div>
    </fieldset>
  );
}

export function Settings() {
  const dialog = useRef<HTMLDialogElement>(null);
  const preferences = usePreferences();
  const hasPlays = useHistory((s) => s.plays.size > 0);
  const [confirm, setConfirm] = useState(false);
  const close = () => useUi.getState().setSettingsOpen(false);

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  return (
    <dialog ref={dialog} aria-label="Settings" onCancel={close} onKeyDown={(e) => e.stopPropagation()}
      onClick={(e) => { if (e.target === dialog.current) close(); }}
      className="m-auto max-h-[90vh] w-[min(460px,90vw)] rounded-3xl bg-raised p-0 text-white shadow-2xl backdrop:bg-black/55">
      <div className="p-6">
        <header className="mb-3 flex items-center justify-between">
          <h2 className="text-xl font-semibold">Settings</h2>
          <button type="button" aria-label="Close Settings" onClick={close} className="rounded-full bg-white/10 p-2 hover:bg-white/15">
            <X size={16} />
          </button>
        </header>
        {hasCoreAudio && <AudioOutput />}
        {options.map(([key, label, description]) => (
          <label key={key} className="flex items-center justify-between gap-6 border-b border-white/10 py-4">
            <span>
              <span className="block text-sm font-medium">{label}</span>
              <span className="mt-1 block text-xs leading-4 text-white/55">{description}</span>
            </span>
            <button type="button" role="switch" aria-label={label} aria-checked={preferences[key]}
              onClick={() => setPreference(key, !preferences[key])}
              className="group h-6 w-10 shrink-0 rounded-full bg-white/20 p-1 transition-colors aria-checked:bg-white">
              <span className="block size-4 rounded-full bg-white transition-transform group-aria-checked:translate-x-4 group-aria-checked:bg-black" />
            </button>
          </label>
        ))}
        <div className="mt-5 flex items-center justify-between gap-3 text-[13px]">
          {confirm ? (
            <>
              <span>Clear all play counts and dates?</span>
              <button type="button" onClick={() => setConfirm(false)}>Cancel</button>
              <button type="button" className="text-red-300" onClick={() => { clearHistory(); setConfirm(false); }}>Clear</button>
            </>
          ) : (
            <button type="button" disabled={!hasPlays} onClick={() => setConfirm(true)} className="text-red-300 disabled:text-white/35">
              Clear listening history
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
