import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api/client";
import type { ScanJob, ScanStatus } from "../api/types";
import { useLibrary } from "../state/library";
import { ScannerCard } from "./ScannerCard";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("polls until completion after losing the progress stream", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let stream: EventSource;
  vi.stubGlobal("EventSource", class {
    constructor() { stream = this as unknown as EventSource; }
    close() {}
  });
  const status = (status: ScanJob["status"]): ScanStatus => ({
    job: { status, discovered: 1, processed: 1, failed: 0, analyzed: 1, skipped: 0 } as ScanJob,
    watching: [],
  });
  vi.spyOn(api, "scanStatus")
    .mockResolvedValueOnce(status("running"))
    .mockResolvedValueOnce(status("running"))
    .mockResolvedValue(status("completed"));
  vi.spyOn(useLibrary.getState(), "reload").mockResolvedValue();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ScannerCard />));
    await act(async () => { stream.onerror?.(new Event("error")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(host.querySelector("input")?.disabled).toBe(false);
    expect(host.textContent).toContain("Done");
    expect(api.scanStatus).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
  }
});
