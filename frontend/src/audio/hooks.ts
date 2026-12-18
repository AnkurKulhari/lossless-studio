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
    // A seek shows up at once instead of on the next frame that crosses `resolution`.
    const off = engine.onSeek((t) => {
      last.current = t;
      setTime(t);
    });
    return () => {
      cancelAnimationFrame(frame);
      off();
    };
  }, [resolution]);
  return time;
}

/**
 * Index of the synced lyric line at the playhead, -1 before the first line.
 *
 * While audio plays, a requestAnimationFrame loop reads the element's time directly (the
 * `timeupdate` event only fires about four times a second). When paused, the loop stops. A seek
 * resyncs immediately, both when it is requested and when the element reports `seeked`. React
 * re-renders only when the line actually changes.
 */
export function useActiveLine<T>(lines: readonly T[], indexAt: (lines: readonly T[], t: number) => number): number {
  const [active, setActive] = useState(() => indexAt(lines, engine.getCurrentTime()));
  useEffect(() => {
    let frame = 0;
    let looping = false;
    const sync = (t = engine.getCurrentTime()) => setActive(indexAt(lines, t));
    const loop = () => {
      sync();
      frame = requestAnimationFrame(loop);
    };
    const follow = () => {
      const playing = engine.getState().playing;
      if (playing && !looping) {
        looping = true;
        frame = requestAnimationFrame(loop);
      } else if (!playing && looping) {
        looping = false;
        cancelAnimationFrame(frame);
        sync();
      }
    };
    sync();
    follow();
    const offState = engine.subscribe(follow);
    const offSeek = engine.onSeek((t) => sync(t));
    return () => {
      cancelAnimationFrame(frame);
      offState();
      offSeek();
    };
  }, [lines, indexAt]);
  return active;
}
