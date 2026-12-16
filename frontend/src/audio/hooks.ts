import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { engine, type EngineState } from "./engine";

export function useEngine(): EngineState {
  return useSyncExternalStore(engine.subscribe, engine.getState);
}

/**
 * Playhead in seconds, refreshed every animation frame but only re-rendering
 * when the value moves by at least `resolution` seconds.
 */
export function usePlayhead(resolution = 0.05): number {
  const [time, setTime] = useState(0);
  const last = useRef(0);
  useEffect(() => {
    let frame = 0;
    const loop = () => {
      const t = engine.getCurrentTime();
      if (Math.abs(t - last.current) >= resolution || (t === 0 && last.current !== 0)) {
        last.current = t;
        setTime(t);
      }
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [resolution]);
  return time;
}
