import type {
  AnalysisReport,
  ArtworkFetchOut,
  ArtworkUndoOut,
  LyricsLookupOut,
  LyricsOut,
  BatchTagsResponse,
  ScanStatus,
  SpectrogramPayload,
  TagUpdate,
  TrackPage,
} from "./types";

export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** FastAPI's `detail` is a string, `{message}`, or a list of validation errors. */
export function describeDetail(detail: unknown, fallback: string): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    const parts = detail.map((d) => {
      if (d && typeof d === "object" && "msg" in d) {
        const loc = Array.isArray((d as { loc?: unknown[] }).loc)
          ? ((d as { loc: unknown[] }).loc.filter((p) => p !== "body" && p !== "query").join("."))
          : "";
        return loc ? `${loc}: ${String((d as { msg: unknown }).msg)}` : String((d as { msg: unknown }).msg);
      }
      return String(d);
    });
    return parts.join("; ") || fallback;
  }
  if (detail && typeof detail === "object" && "message" in detail) {
    return String((detail as { message: unknown }).message);
  }
  return fallback;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiError("Cannot reach the Lossless Studio backend at 127.0.0.1:8000.", 0);
  }
  if (!res.ok) {
    let detail: unknown;
    try {
      detail = (await res.json() as { detail?: unknown }).detail;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(describeDetail(detail, `${res.status} ${res.statusText}`), res.status);
  }
  return (await res.json()) as T;
}

export const api = {
  listTracks(params: URLSearchParams, signal?: AbortSignal): Promise<TrackPage> {
    return request(`/api/tracks?${params.toString()}`, { signal });
  },
  report(id: number, signal?: AbortSignal): Promise<AnalysisReport> {
    return request(`/api/tracks/${id}/report`, { signal });
  },
  spectrogram(id: number, signal?: AbortSignal): Promise<SpectrogramPayload> {
    return request(`/api/tracks/${id}/spectrogram`, { signal });
  },
  scanStatus(signal?: AbortSignal): Promise<ScanStatus> {
    return request("/api/scan/status", { signal });
  },
  /** Resolves with the queued job. A 409 means a scan is already running (see `ApiError`). */
  startScan(path: string): Promise<ScanStatus> {
    return request("/api/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
  },
  lyrics(id: number, signal?: AbortSignal): Promise<LyricsOut> {
    return request(`/api/tracks/${id}/lyrics`, { signal });
  },
  lookupLyrics(id: number, signal?: AbortSignal): Promise<LyricsLookupOut> {
    return request(`/api/tracks/${id}/lyrics/lookup`, { method: "POST", signal });
  },
  saveLyrics(id: number, text: string): Promise<LyricsOut> {
    return request(`/api/tracks/${id}/lyrics`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  },
  fetchArtwork(trackId: number): Promise<ArtworkFetchOut> {
    return request(`/api/tracks/${trackId}/artwork/fetch`, { method: "POST" });
  },
  undoArtwork(albumId: number, sha256: string): Promise<ArtworkUndoOut> {
    return request(`/api/albums/${albumId}/artwork/undo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sha256 }),
    });
  },
  batchTags(trackIds: number[], tags: TagUpdate): Promise<BatchTagsResponse> {
    return request("/api/tracks/batch-tags", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ track_ids: trackIds, tags }),
    });
  },
};

export const coverUrl = (albumId: number, version?: string): string =>
  `/api/albums/${albumId}/cover${version ? `?v=${encodeURIComponent(version)}` : ""}`;
export const streamUrl = (trackId: number): string => `/api/tracks/${trackId}/stream`;
export const SCAN_STREAM_URL = "/api/scan/status?stream=true";
