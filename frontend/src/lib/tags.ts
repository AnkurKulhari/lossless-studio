import type { TagField, TagUpdate, Track } from "../api/types";

export type FieldKind = "text" | "date" | "number";

export interface FieldSpec {
  key: TagField;
  label: string;
  kind: FieldKind;
}

export const TAG_FIELDS: readonly FieldSpec[] = [
  { key: "title", label: "Title", kind: "text" },
  { key: "artist", label: "Artist", kind: "text" },
  { key: "album", label: "Album", kind: "text" },
  { key: "album_artist", label: "Album Artist", kind: "text" },
  { key: "genre", label: "Genre", kind: "text" },
  { key: "date", label: "Date", kind: "date" },
  { key: "track_number", label: "Track", kind: "number" },
  { key: "track_total", label: "Of", kind: "number" },
  { key: "disc_number", label: "Disc", kind: "number" },
  { key: "disc_total", label: "Of", kind: "number" },
];

/** What the user wants for one field: leave it, set it, or remove the tag. */
export interface FieldState {
  mode: "keep" | "set" | "remove";
  value: string;
}

export type FormState = Record<TagField, FieldState>;

/** The value every track shares for `field`, `null` when none is set, or `"mixed"`. */
export function commonValue(tracks: readonly Track[], field: TagField): string | null | "mixed" {
  let seen: string | null | undefined;
  for (const t of tracks) {
    const raw = t[field];
    const v = raw == null || raw === "" ? null : String(raw);
    if (seen === undefined) seen = v;
    else if (seen !== v) return "mixed";
  }
  return seen ?? null;
}

export function initialForm(tracks: readonly Track[]): { form: FormState; mixed: Record<TagField, boolean> } {
  const form = {} as FormState;
  const mixed = {} as Record<TagField, boolean>;
  for (const { key } of TAG_FIELDS) {
    const common = commonValue(tracks, key);
    mixed[key] = common === "mixed";
    form[key] = { mode: "keep", value: common === "mixed" || common === null ? "" : common };
  }
  return { form, mixed };
}

const CONTROL_CHARS = /[\x00\r\n]/;
const DATE = /^\d{4}(-\d{2}){0,2}$/;

/** Mirrors the validation in backend/api/schemas.py `TagUpdate`. */
export function validateField(spec: FieldSpec, raw: string): { value: string | number } | { error: string } {
  const value = raw.trim();
  if (value === "") return { error: "Enter a value, or choose Remove tag." };
  switch (spec.kind) {
    case "text":
      if (value.length > 1000) return { error: "At most 1000 characters." };
      if (CONTROL_CHARS.test(value)) return { error: "Line breaks are not allowed." };
      return { value };
    case "date":
      return DATE.test(value) ? { value } : { error: "Use YYYY, YYYY-MM or YYYY-MM-DD." };
    case "number": {
      const n = Number(value);
      return /^\d+$/.test(value) && n >= 1 && n <= 9999 ? { value: n } : { error: "Whole number from 1 to 9999." };
    }
  }
}

export interface BuiltUpdate {
  update: TagUpdate;
  errors: Partial<Record<TagField, string>>;
}

/** Turn the form into the request body, keeping only fields the user actually changed. */
export function buildUpdate(form: FormState, initial: FormState): BuiltUpdate {
  const update: TagUpdate = {};
  const errors: Partial<Record<TagField, string>> = {};
  for (const spec of TAG_FIELDS) {
    const f = form[spec.key];
    if (f.mode === "remove") {
      update[spec.key] = null;
    } else if (f.mode === "set" && f.value.trim() !== initial[spec.key].value.trim()) {
      const result = validateField(spec, f.value);
      if ("error" in result) errors[spec.key] = result.error;
      else update[spec.key] = result.value;
    }
  }
  return { update, errors };
}

/** True when the backend refused because the container cannot hold tags. */
export const isReadOnlyError = (message: string | null): boolean => !!message && /not supported|read-only/i.test(message);
