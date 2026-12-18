import { describe, expect, it } from "vitest";
import type { Track } from "../api/types";
import { describeDetail } from "../api/client";
import { paletteLut } from "./colormap";
import { formatDb, formatHz, formatRemaining, formatSampleRate, formatSignedDb, formatSpec, formatTime } from "./format";
import { dbToLinear, matchLoudness, volumeToGain } from "./loudness";
import { buildTrackParams, EMPTY_FACETS } from "./query";
import { isHiRes, qualityTier, TIER_LABEL } from "./quality";
import { applyClick } from "./selection";
import { decodeSpectrogram, findBin, freqTicks, renderPixels, sampleAt, timeTicks } from "./spectrogram";
import { buildUpdate, commonValue, initialForm, validateField, TAG_FIELDS } from "./tags";

const track = (over: Partial<Track> = {}): Track => ({
  id: 1,
  file_path: "/m/a.flac",
  status: "ok",
  error: null,
  scanned_at: 0,
  album_id: 1,
  title: "T",
  artist: "A",
  album_artist: null,
  album: "Al",
  genre: null,
  date: null,
  year: null,
  track_number: null,
  track_total: null,
  disc_number: null,
  disc_total: null,
  codec: "FLAC",
  sample_rate: 44100,
  bit_depth: 16,
  channels: 2,
  duration_sec: 10,
  bitrate: null,
  file_size: 1,
  dr_score: 10,
  integrated_lufs: -14,
  true_peak_dbtp: -1,
  transcode_verdict: "AUTHENTIC_LOSSLESS",
  transcode_confidence: 1,
  transcode_cutoff_hz: null,
  md5_status: null,
  clipped_samples: 0,
  ...over,
});

describe("format", () => {
  it("formats timecodes", () => {
    expect(formatTime(0)).toBe("0:00");
    expect(formatTime(65.9)).toBe("1:05");
    expect(formatTime(3661)).toBe("1:01:01");
    expect(formatTime(null)).toBe("–:––");
    expect(formatRemaining(10, 100)).toBe("\u22121:30");
  });
  it("formats audio specs", () => {
    expect(formatSampleRate(44100)).toBe("44.1kHz");
    expect(formatSampleRate(96000)).toBe("96kHz");
    expect(formatSpec(24, 96000)).toBe("24-bit/96kHz");
    expect(formatHz(16036.8)).toBe("16.0 kHz");
    expect(formatHz(440)).toBe("440 Hz");
  });
  it("uses a typographic minus and never prints -0.0", () => {
    expect(formatDb(-13.17)).toBe("\u221213.2");
    expect(formatDb(-0.01)).toBe("0.0");
    expect(formatDb(null)).toBe("–");
    expect(formatSignedDb(-6.04)).toBe("\u22126.0");
    expect(formatSignedDb(0)).toBe("0.0");
  });
});

describe("loudness matching", () => {
  it("attenuates the louder deck to the quieter one and never boosts", () => {
    const m = matchLoudness(-13.2, -19.2);
    expect(m.matched).toBe(true);
    expect(m.db.A).toBeCloseTo(-6, 5);
    expect(m.db.B).toBe(0);
    expect(dbToLinear(m.db.A)).toBeCloseTo(0.501, 3);
  });
  it("applies no trim when a LUFS value is missing", () => {
    expect(matchLoudness(null, -14)).toEqual({ db: { A: 0, B: 0 }, matched: false });
    expect(matchLoudness(-14, Number.NaN).matched).toBe(false);
  });
  it("is symmetric and leaves equal tracks alone", () => {
    expect(matchLoudness(-10, -10).db).toEqual({ A: 0, B: 0 });
    expect(matchLoudness(-20, -10).db).toEqual({ A: 0, B: -10 });
  });
  it("tapers volume", () => {
    expect(volumeToGain(0.5)).toBe(0.25);
    expect(volumeToGain(2)).toBe(1);
    expect(volumeToGain(-1)).toBe(0);
  });
});

describe("track query", () => {
  const sort = { key: "artist", order: "asc" } as const;
  it("maps facets to repeated API parameters", () => {
    const p = buildTrackParams("all", { codecs: ["FLAC", "ALAC"], sampleRates: [96000], bitDepths: [24], minDr: 8 }, sort, 2000)!;
    expect(p.getAll("codec")).toEqual(["FLAC", "ALAC"]);
    expect(p.getAll("sample_rate")).toEqual(["96000"]);
    expect(p.getAll("bit_depth")).toEqual(["24"]);
    expect(p.get("dr_min")).toBe("8");
    expect(p.get("sort")).toBe("artist");
    expect(p.get("offset")).toBe("2000");
    expect(p.get("limit")).toBe("1000");
  });
  it("omits an inactive DR minimum", () => {
    expect(buildTrackParams("all", EMPTY_FACETS, sort, 0)!.has("dr_min")).toBe(false);
  });
  it("Hi-Res section means 24/32-bit and intersects with the bit-depth facet", () => {
    expect(buildTrackParams("hires", EMPTY_FACETS, sort, 0)!.getAll("bit_depth")).toEqual(["24", "32"]);
    expect(buildTrackParams("hires", { ...EMPTY_FACETS, bitDepths: [16, 24] }, sort, 0)!.getAll("bit_depth")).toEqual(["24"]);
    expect(buildTrackParams("hires", { ...EMPTY_FACETS, bitDepths: [16] }, sort, 0)).toBeNull();
  });
  it("Flagged section filters on both transcode verdicts", () => {
    expect(buildTrackParams("flagged", EMPTY_FACETS, sort, 0)!.getAll("verdict")).toEqual(["SUSPECTED_TRANSCODE", "LOSSY_SOURCE"]);
  });
});

describe("quality tiers", () => {
  it("flags transcodes before resolution", () => {
    expect(qualityTier(track({ transcode_verdict: "LOSSY_SOURCE", bit_depth: 24, sample_rate: 96000 }))).toBe("transcode");
    expect(qualityTier(track({ transcode_verdict: "SUSPECTED_TRANSCODE" }))).toBe("transcode");
  });
  it("replaces the Hi-Res badge with the upsample warning for both flagged verdicts", () => {
    for (const verdict of ["SUSPECTED_TRANSCODE", "LOSSY_SOURCE"] as const) {
      const tier = qualityTier(track({ transcode_verdict: verdict, bit_depth: 24, sample_rate: 96000 }));
      expect(tier).toBe("transcode");
      expect(TIER_LABEL[tier]).toBe("Upsampled / Transcode");
    }
    expect(TIER_LABEL[qualityTier(track({ bit_depth: 24, sample_rate: 96000 }))]).toBe("Hi-Res Lossless");
  });
  it("separates hi-res from CD-quality lossless", () => {
    expect(qualityTier(track())).toBe("lossless");
    expect(qualityTier(track({ bit_depth: 24, sample_rate: 96000 }))).toBe("hires");
    expect(isHiRes({ bit_depth: 16, sample_rate: 48000 })).toBe(false);
    expect(isHiRes({ bit_depth: 24, sample_rate: 44100 })).toBe(true);
  });
  it("does not rate files that failed analysis", () => {
    expect(qualityTier(track({ status: "error" }))).toBe("unknown");
  });
});

describe("row selection", () => {
  const ids = [10, 11, 12, 13, 14];
  const none = new Set<number>();
  it("plain click selects one row", () => {
    expect(applyClick(ids, new Set([10, 11]), null, 3, { shift: false, toggle: false })).toEqual({ selection: new Set([13]), anchor: 3 });
  });
  it("toggle adds and removes", () => {
    const a = applyClick(ids, none, null, 1, { shift: false, toggle: true });
    const b = applyClick(ids, a.selection, a.anchor, 3, { shift: false, toggle: true });
    expect([...b.selection].sort()).toEqual([11, 13]);
    expect(applyClick(ids, b.selection, b.anchor, 1, { shift: false, toggle: true }).selection).toEqual(new Set([13]));
  });
  it("shift selects the range from the anchor in either direction and keeps the anchor", () => {
    expect(applyClick(ids, new Set([12]), 1, 3, { shift: true, toggle: false })).toEqual({ selection: new Set([11, 12, 13]), anchor: 1 });
    expect(applyClick(ids, new Set([12]), 3, 1, { shift: true, toggle: false }).selection).toEqual(new Set([11, 12, 13]));
  });
  it("shift+toggle extends the existing selection", () => {
    expect(applyClick(ids, new Set([10]), 3, 4, { shift: true, toggle: true }).selection).toEqual(new Set([10, 13, 14]));
  });
});

describe("tag form", () => {
  const a = track({ id: 1, artist: "X", album: "Same", track_number: 1 });
  const b = track({ id: 2, artist: "Y", album: "Same", track_number: null });

  it("finds shared, empty and mixed values", () => {
    expect(commonValue([a, b], "album")).toBe("Same");
    expect(commonValue([a, b], "artist")).toBe("mixed");
    expect(commonValue([a, b], "genre")).toBeNull();
    expect(commonValue([a, b], "track_number")).toBe("mixed");
  });

  it("sends only fields the user changed", () => {
    const { form } = initialForm([a, b]);
    const initial = structuredClone(form);
    expect(buildUpdate(form, initial).update).toEqual({});

    form.album = { mode: "set", value: "Same" }; // retyped, unchanged
    form.artist = { mode: "set", value: "  New Artist " };
    form.genre = { mode: "remove", value: "" };
    form.track_total = { mode: "set", value: "12" };
    expect(buildUpdate(form, initial).update).toEqual({ artist: "New Artist", genre: null, track_total: 12 });
  });

  it("reports client-side validation errors that mirror the API", () => {
    const { form } = initialForm([a, b]);
    const initial = structuredClone(form);
    form.date = { mode: "set", value: "21-1" };
    form.track_number = { mode: "set", value: "0" };
    form.title = { mode: "set", value: "x" };
    const { update, errors } = buildUpdate(form, initial);
    expect(update).toEqual({ title: "x" });
    expect(errors.date).toMatch(/YYYY/);
    expect(errors.track_number).toMatch(/1 to 9999/);
  });

  it("validates each kind", () => {
    const spec = (k: string) => TAG_FIELDS.find((f) => f.key === k)!;
    expect(validateField(spec("date"), "2021-05")).toEqual({ value: "2021-05" });
    expect(validateField(spec("date"), "2021-5")).toHaveProperty("error");
    expect(validateField(spec("title"), "a\nb")).toHaveProperty("error");
    expect(validateField(spec("title"), "x".repeat(1001))).toHaveProperty("error");
    expect(validateField(spec("track_number"), "9999")).toEqual({ value: 9999 });
    expect(validateField(spec("track_number"), "1.5")).toHaveProperty("error");
    expect(validateField(spec("artist"), "   ")).toHaveProperty("error");
  });
});

describe("api errors", () => {
  it("describes FastAPI detail shapes", () => {
    expect(describeDetail("not a directory: /x", "f")).toBe("not a directory: /x");
    expect(describeDetail({ message: "busy" }, "f")).toBe("busy");
    expect(describeDetail([{ loc: ["body", "tags", "date"], msg: "bad date" }], "f")).toBe("tags.date: bad date");
    expect(describeDetail(undefined, "fallback")).toBe("fallback");
  });
});

describe("spectrogram", () => {
  // 4 rows (0-24k in 6k bands) x 2 cols (0-1s, 1-2s). Row 0 is the lowest band.
  const bytes = Uint8Array.from([0, 10, 20, 30, 40, 50, 60, 70].map((v) => v * 3));
  const payload = {
    shape: [4, 2] as [number, number],
    freq_edges_hz: [0, 6000, 12000, 18000, 24000],
    time_edges_s: [0, 1, 2],
    floor_db: -120,
    sample_rate: 48000,
    n_fft: 4096,
    data: btoa(String.fromCharCode(...bytes)),
  };
  const spec = decodeSpectrogram(payload);

  it("decodes shape, axes and Nyquist", () => {
    expect(spec.rows).toBe(4);
    expect(spec.nyquist).toBe(24000);
    expect(spec.duration).toBe(2);
    expect(spec.data[2]).toBe(60);
  });
  it("rejects data that does not match the declared shape", () => {
    expect(() => decodeSpectrogram({ ...payload, shape: [5, 2] })).toThrow(/expected 10/);
  });
  it("finds bins by edge", () => {
    expect(findBin(spec.freqEdges, 0)).toBe(0);
    expect(findBin(spec.freqEdges, 6000)).toBe(1);
    expect(findBin(spec.freqEdges, 23999)).toBe(3);
    expect(findBin(spec.freqEdges, 24000)).toBe(3);
    expect(findBin(spec.freqEdges, 1e9)).toBe(3);
  });
  it("reads frequency, time and level under the cursor (top of the plot is Nyquist)", () => {
    const top = sampleAt(spec, 0.9, 0.0); // 24 kHz edge, second column -> row 3, col 1
    expect(top.hz).toBe(24000);
    expect(top.seconds).toBeCloseTo(1.8);
    expect(top.db).toBeCloseTo(-120 + (spec.data[3 * 2 + 1]! / 255) * 120, 6);
    const bottom = sampleAt(spec, 0, 1); // 0 Hz, t=0 -> row 0, col 0
    expect(bottom.hz).toBe(0);
    expect(bottom.db).toBeCloseTo(-120, 6);
  });
  it("paints low frequencies at the bottom", () => {
    const lut = new Uint8ClampedArray(256 * 4);
    for (let v = 0; v < 256; v++) lut.set([v, 0, 0, 255], v * 4);
    const px = renderPixels(spec, 2, 4, lut);
    const red = (x: number, y: number) => px[(y * 2 + x) * 4]!;
    expect(red(0, 3)).toBe(spec.data[0]); // bottom-left = row 0, col 0
    expect(red(1, 0)).toBe(spec.data[3 * 2 + 1]); // top-right = row 3, col 1
  });
  it("picks round ticks within the limit", () => {
    expect(freqTicks(24000, 7)).toEqual([0, 5000, 10000, 15000, 20000]);
    expect(freqTicks(96000, 8).every((v) => v % 1000 === 0)).toBe(true);
    expect(timeTicks(240, 6).length).toBeLessThanOrEqual(6);
  });
});

describe("palette", () => {
  it("builds 256-colour lookup tables from near-black to light", () => {
    for (const name of ["magma", "inferno"] as const) {
      const lut = paletteLut(name);
      expect(lut.length).toBe(1024);
      expect([lut[0], lut[1], lut[2]]).toEqual([0, 0, 4]);
      expect(lut[255 * 4]! + lut[255 * 4 + 1]! + lut[255 * 4 + 2]!).toBeGreaterThan(600);
      expect(lut[255 * 4 + 3]).toBe(255);
    }
  });
});

describe("axis labels", () => {
  it("shortens kHz ticks", async () => {
    const { formatAxisHz } = await import("./format");
    expect(formatAxisHz(0)).toBe("0");
    expect(formatAxisHz(500)).toBe("500");
    expect(formatAxisHz(5000)).toBe("5k");
    expect(formatAxisHz(22050)).toBe("22.05k");
  });
});
