/** Shapes returned by the FastAPI backend (backend/api/schemas.py and AnalysisReport.to_dict()). */

export type Verdict = "AUTHENTIC_LOSSLESS" | "SUSPECTED_TRANSCODE" | "LOSSY_SOURCE" | "INCONCLUSIVE";
export type CodecName = "FLAC" | "PCM" | "ALAC";

export interface Track {
  id: number;
  file_path: string;
  status: "ok" | "error" | "decoder_unavailable";
  error: string | null;
  scanned_at: number;
  album_id: number | null;
  title: string | null;
  artist: string | null;
  album_artist: string | null;
  album: string | null;
  genre: string | null;
  date: string | null;
  year: number | null;
  track_number: number | null;
  track_total: number | null;
  disc_number: number | null;
  disc_total: number | null;
  codec: CodecName | null;
  sample_rate: number | null;
  bit_depth: number | null;
  channels: number | null;
  duration_sec: number | null;
  bitrate: number | null;
  file_size: number;
  dr_score: number | null;
  integrated_lufs: number | null;
  true_peak_dbtp: number | null;
  transcode_verdict: Verdict | null;
  transcode_confidence: number | null;
  transcode_cutoff_hz: number | null;
  md5_status: string | null;
  clipped_samples: number | null;
}

export interface TrackPage {
  total: number;
  limit: number;
  offset: number;
  items: Track[];
}

export interface LibraryHealth {
  missing_artwork: number[];
  duplicates: { match: "pcm" | "chromaprint" | "analysis"; track_ids: number[] }[];
}

export type JobStatus = "queued" | "running" | "completed" | "failed";

export interface ScanJob {
  id: number;
  root_path: string;
  status: JobStatus;
  force: boolean;
  prune: boolean;
  discovered: number;
  processed: number;
  skipped: number;
  analyzed: number;
  failed: number;
  removed: number;
  message: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface ScanStatus {
  job: ScanJob | null;
  watching: string[];
}

export interface Md5Report {
  status: "MATCH" | "MISMATCH" | "NOT_PRESENT" | "NOT_APPLICABLE";
  stored_md5_hex: string | null;
  computed_md5_hex: string | null;
}

export interface BitDepthReport {
  status: "OK" | "SILENT" | "NOT_APPLICABLE";
  container_bits: number | null;
  effective_bits: number | null;
  padded_bits: number | null;
  is_zero_padded: boolean | null;
}

export interface AnalysisReport {
  metadata: {
    container: string;
    codec: string;
    sample_rate: number;
    channels: number;
    bits_per_sample: number | null;
    duration_s: number | null;
    warnings: string[];
  };
  integrity: { md5: Md5Report; bit_depth: BitDepthReport };
  loudness: {
    integrated_lufs: number | null;
    loudness_range_lu: number | null;
    true_peak_dbtp: number | null;
    sample_peak_dbfs: number | null;
    dr_score: number | null;
    crest_factor_db: number | null;
    clipping: { clipped_samples: number; clip_events: number; longest_run: number };
  };
  transcode: {
    verdict: Verdict;
    cutoff_hz: number | null;
    confidence: number | null;
    nyquist_hz: number | null;
    /** Set when the verdict comes from upsample detection (e.g. 44.1 kHz audio in a 96 kHz file). */
    explanation?: string | null;
  };
}

/** `data` is base64 of row-major uint8, row 0 = lowest frequency. */
export interface SpectrogramPayload {
  shape: [number, number];
  freq_edges_hz: number[];
  time_edges_s: number[];
  floor_db: number;
  sample_rate: number;
  n_fft: number;
  data: string;
}

export type TagField =
  | "title"
  | "artist"
  | "album"
  | "album_artist"
  | "genre"
  | "date"
  | "track_number"
  | "track_total"
  | "disc_number"
  | "disc_total";

/** Absent = leave alone, null = remove the tag. */
export type TagUpdate = Partial<Record<TagField, string | number | null>>;

export interface BatchTagsResponse {
  updated: number;
  failed: number;
  results: { track_id: number; ok: boolean; error: string | null }[];
}

export interface LyricLine {
  time_s: number | null;
  text: string;
}
export interface LyricsBody {
  kind: "synced" | "plain";
  text: string;
  lines: LyricLine[];
}
export interface LyricsOut {
  track_id: number;
  writable: boolean;
  container: string;
  lyrics: LyricsBody | null;
}
export interface LyricsLookupOut {
  status: "found" | "not_found" | "instrumental";
  searched_title: string;
  searched_artist: string;
  match: { lrclib_id: number; track_name: string; artist_name: string; album_name: string; duration_s: number } | null;
  lyrics: LyricsBody | null;
}
export interface ArtworkFetchOut {
  status: "present" | "applied" | "stored_only" | "not_found" | "skipped" | "unavailable";
  album_id: number | null;
  album_title: string | null;
  cover_sha256: string | null;
  source: "coverartarchive" | "itunes" | null;
  applied: number;
  failed: { track_id: number; error: string }[];
  remembered: boolean;
  message: string | null;
}
export interface ArtworkUndoOut {
  removed: number;
  skipped: number;
  cover_cleared: boolean;
  failed: { track_id: number; error: string }[];
}
