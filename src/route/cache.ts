// The answer cache (SPEC "Response"): the same search or read within the TTL gets the stored answer, marked `cached`,
// instead of a second round of calls that spends allowances.
import type { SearchRequest, SearchResponse } from "../outcome.ts";
import type { ReadResponse } from "../read/read.ts";
import type { AnswerOptions, Answerer } from "../runtime/runtime.ts";

export const CACHE_ENTRIES = 200;
export const DEFAULT_CACHE_TTL_S = 300;
const MAX_CACHE_TTL_S = 86_400;

/** `SEARCH_ROUTER_CACHE_TTL_S`: whole seconds an answer is kept, `0` for none; default 300. */
export function parseCacheTtl(text: string | undefined): { ok: true; ttlMs: number } | { ok: false; error: string } {
  if (text === undefined || text.trim() === "") return { ok: true, ttlMs: DEFAULT_CACHE_TTL_S * 1000 };
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed) || Number(trimmed) > MAX_CACHE_TTL_S) {
    return { ok: false, error: `SEARCH_ROUTER_CACHE_TTL_S must be a whole number of seconds from 0 to ${MAX_CACHE_TTL_S}` };
  }
  return { ok: true, ttlMs: Number(trimmed) * 1000 };
}

/** The query lowercased with its spaces collapsed, and every other field as given. */
export function searchKey(request: SearchRequest): string {
  const fields = Object.entries(request)
    .map(([name, value]): [string, unknown] => [name, name === "query" ? String(value).toLowerCase().replace(/\s+/g, " ").trim() : value])
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `search ${JSON.stringify(fields)}`;
}

export function readKey(url: string, maxChars: number | undefined): string {
  return `read ${JSON.stringify([url, maxChars ?? null])}`;
}

type Stored = { at: number } & ({ kind: "search"; response: SearchResponse } | { kind: "read"; response: ReadResponse });

/** Answered searches and pages read are kept for `ttlMs`, at most `capacity` of them, least recently used out first. */
export function withAnswerCache(answerer: Answerer, ttlMs: number, now: () => number = Date.now, capacity = CACHE_ENTRIES): Answerer {
  const entries = new Map<string, Stored>();

  const take = (key: string): Stored | null => {
    const entry = entries.get(key);
    if (entry === undefined) return null;
    entries.delete(key);
    if (now() - entry.at >= ttlMs) return null;
    entries.set(key, entry);
    return entry;
  };
  const keep = (key: string, stored: Stored): void => {
    entries.delete(key);
    entries.set(key, stored);
    for (const oldest of entries.keys()) {
      if (entries.size <= capacity) break;
      entries.delete(oldest);
    }
  };

  return {
    async search(request: SearchRequest, options: AnswerOptions = {}): Promise<SearchResponse> {
      const key = searchKey(request);
      const found = options.noCache === true ? null : take(key);
      if (found?.kind === "search") return { ...found.response, cached: { ageMs: now() - found.at } };
      const response = await answerer.search(request, options);
      if (response.verdict === "answered") keep(key, { kind: "search", response, at: now() });
      return response;
    },
    async read(url: string, maxChars?: number, options: AnswerOptions = {}): Promise<ReadResponse> {
      const key = readKey(url, maxChars);
      const found = options.noCache === true ? null : take(key);
      if (found?.kind === "read") return { ...found.response, cached: { ageMs: now() - found.at } };
      const response = await answerer.read(url, maxChars, options);
      if (response.verdict === "read") keep(key, { kind: "read", response, at: now() });
      return response;
    },
  };
}
