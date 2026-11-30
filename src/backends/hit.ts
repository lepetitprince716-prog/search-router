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

const ISO_PREFIX = /^(\d{4})-(\d{2})-(\d{2})/;

/** ISO date (YYYY-MM-DD) from a backend's date text, or null when it is missing or unreadable. */
export function toIsoDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "") return null;
  const iso = ISO_PREFIX.exec(text);
  if (iso) {
    const day = iso[0];
    return Number.isNaN(Date.parse(`${day}T00:00:00Z`)) ? null : day;
  }
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString().slice(0, 10);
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
