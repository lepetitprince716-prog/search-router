import { MAX_SNIPPET, type BackendId, type Hit } from "../outcome.ts";
import { cleanField } from "../sanitize/text.ts";
import { matchesSite } from "./site.ts";

export interface RawHit {
  title: unknown;
  url: unknown;
  snippet: unknown;
  date: unknown;
}

export const MAX_TITLE = 300;

const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}(?=$|[Tt\s])/;
const WEEKDAY_PREFIX = /^(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?),?\s+/i;
const CALENDAR_PREFIX = /^([a-z]+|\d{1,4})[\s./-]+([a-z]+|\d{1,2}),?[\s./-]+(\d{1,4})(?=$|\s)/i;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const TIME_ZONE = /(?:\b(?:gmt|utc|[ecmp][sd]t)|[+-]\d{2}:?\d{2}|\dZ)\s*(?:\([^)]*\)\s*)?$/i;

function checkedDay(day: string): string | null {
  const date = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day ? day : null;
}

/** ISO date (YYYY-MM-DD) from a backend's date text, or null when it is missing or unreadable. */
export function toIsoDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const iso = ISO_PREFIX.exec(text);
  // For ISO timestamps, keep the day the backend supplied in its own offset.
  if (iso !== null) return checkedDay(iso[0]);

  // Read all three calendar fields instead of letting Date.parse infer them (e.g. from a bare number).
  const calendar = text.replace(WEEKDAY_PREFIX, "");
  const fields = CALENDAR_PREFIX.exec(calendar);
  if (fields === null) return null;
  const first = fields[1]!;
  const middle = fields[2]!;
  const last = fields[3]!;
  const yearFirst = /^\d{4}$/.test(first);
  const year = yearFirst ? first : last;
  let month = yearFirst ? middle : first;
  let day = yearFirst ? last : middle;
  if (!yearFirst && /^\d/.test(first) && /^[a-z]/i.test(middle)) [month, day] = [middle, first];
  if (year.length !== 4 || !/^\d{1,2}$/.test(day)) return null;
  if (/^[a-z]/i.test(month)) {
    const name = month.toLowerCase();
    month = String(MONTHS.findIndex((m) => m === name || m.slice(0, 3) === name) + 1);
  }
  const date = checkedDay(`${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`);
  const time = calendar.slice(fields[0].length).trim();
  if (date === null || time === "") return date;
  // Preserve explicit offsets on non-ISO timestamps; a missing zone is UTC, never the machine's zone.
  const ms = Date.parse(`${date} ${time}${TIME_ZONE.test(time) ? "" : " UTC"}`);
  if (Number.isNaN(ms)) return null;
  const stamp = new Date(ms).toISOString();
  return stamp[10] === "T" ? stamp.slice(0, 10) : null;
}

/** The items of a response array that are plain objects; null, numbers, strings and nested arrays are dropped. */
export function objectsIn(items: readonly unknown[]): Record<string, unknown>[] {
  return items.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item));
}

function field(value: unknown): string {
  return typeof value === "string" ? cleanField(value) : "";
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Normalises one backend result into a `Hit`; null when it has no usable http(s) URL. Title and snippet come out as
 * visible plain text (SPEC "Untrusted text": invisible characters and markup), cleaned before they are cut.
 */
export function makeHit(raw: RawHit, backend: BackendId): Hit | null {
  const url = typeof raw.url === "string" ? raw.url.replace(/\s+/g, " ").trim() : "";
  let host: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    host = parsed.hostname;
  } catch {
    return null;
  }
  return {
    title: truncate(field(raw.title), MAX_TITLE) || host,
    url,
    snippet: truncate(field(raw.snippet), MAX_SNIPPET),
    date: toIsoDate(raw.date),
    backend,
  };
}

/** Hits from an array of raw results, dropping unusable or off-site ones before applying `limit`. */
export function makeHits(raws: readonly RawHit[], backend: BackendId, limit: number, site: string | null = null): Hit[] {
  const out: Hit[] = [];
  for (const raw of raws) {
    const hit = makeHit(raw, backend);
    if (hit !== null && matchesSite(hit.url, site)) out.push(hit);
    if (out.length >= limit) break;
  }
  return out;
}
