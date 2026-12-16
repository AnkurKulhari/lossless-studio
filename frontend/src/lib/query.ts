export type Section = "recent" | "albums" | "all" | "hires" | "flagged";
export type SortKey =
  | "title"
  | "artist"
  | "album"
  | "year"
  | "scanned_at"
  | "duration_sec"
  | "sample_rate"
  | "bit_depth"
  | "dr_score"
  | "integrated_lufs";
export type SortOrder = "asc" | "desc";

export interface Facets {
  codecs: string[];
  sampleRates: number[];
  bitDepths: number[];
  /** 0 = no minimum. */
  minDr: number;
}

export const EMPTY_FACETS: Facets = { codecs: [], sampleRates: [], bitDepths: [], minDr: 0 };

export const CODEC_OPTIONS = ["FLAC", "ALAC", "PCM"] as const;
export const SAMPLE_RATE_OPTIONS = [44100, 48000, 88200, 96000, 176400, 192000] as const;
export const BIT_DEPTH_OPTIONS = [16, 24, 32] as const;
export const MAX_DR = 20;

export const SORT_OPTIONS: { key: SortKey; label: string }[] = [
  { key: "title", label: "Title" },
  { key: "artist", label: "Artist" },
  { key: "album", label: "Album" },
  { key: "year", label: "Year" },
  { key: "scanned_at", label: "Date Added" },
  { key: "duration_sec", label: "Duration" },
  { key: "sample_rate", label: "Sample Rate" },
  { key: "bit_depth", label: "Bit Depth" },
  { key: "dr_score", label: "DR Score" },
  { key: "integrated_lufs", label: "Loudness" },
];

const HIRES_BIT_DEPTHS = [24, 32];
const FLAGGED_VERDICTS = ["SUSPECTED_TRANSCODE", "LOSSY_SOURCE"];

export const PAGE_SIZE = 1000; // the API maximum

export const isFacetActive = (f: Facets): boolean =>
  f.codecs.length > 0 || f.sampleRates.length > 0 || f.bitDepths.length > 0 || f.minDr > 0;

/**
 * Query string for one page of `GET /api/tracks`, or `null` when the section and
 * the facets cannot match anything (e.g. Hi-Res 24-Bit with only 16-bit selected).
 */
export function buildTrackParams(
  section: Section,
  facets: Facets,
  sort: { key: SortKey; order: SortOrder },
  offset: number,
  limit: number = PAGE_SIZE,
): URLSearchParams | null {
  const params = new URLSearchParams();

  let bitDepths = facets.bitDepths;
  if (section === "hires") {
    bitDepths = bitDepths.length ? bitDepths.filter((b) => HIRES_BIT_DEPTHS.includes(b)) : HIRES_BIT_DEPTHS;
    if (bitDepths.length === 0) return null;
  }

  for (const c of facets.codecs) params.append("codec", c);
  for (const r of facets.sampleRates) params.append("sample_rate", String(r));
  for (const b of bitDepths) params.append("bit_depth", String(b));
  if (section === "flagged") for (const v of FLAGGED_VERDICTS) params.append("verdict", v);
  if (facets.minDr > 0) params.set("dr_min", String(facets.minDr));

  params.set("sort", sort.key);
  params.set("order", sort.order);
  params.set("limit", String(limit));
  params.set("offset", String(offset));
  return params;
}

export interface SectionDefaults {
  sort: { key: SortKey; order: SortOrder };
  view: "albums" | "list";
}

export const SECTION_DEFAULTS: Record<Section, SectionDefaults> = {
  recent: { sort: { key: "scanned_at", order: "desc" }, view: "albums" },
  albums: { sort: { key: "album", order: "asc" }, view: "albums" },
  all: { sort: { key: "artist", order: "asc" }, view: "list" },
  hires: { sort: { key: "sample_rate", order: "desc" }, view: "albums" },
  flagged: { sort: { key: "artist", order: "asc" }, view: "list" },
};

export const SECTION_TITLE: Record<Section, string> = {
  recent: "Recently Added",
  albums: "Albums",
  all: "All Tracks",
  hires: "Hi-Res 24-Bit",
  flagged: "Flagged Transcodes",
};
