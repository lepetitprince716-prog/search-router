// TinyFish Search REST API with the key TINYFISH_API_KEY (from the key store); disabled without it.
// Docs: https://docs.tinyfish.ai/search-api and https://docs.tinyfish.ai/search-api/reference (read 2026-11-17):
// `GET https://api.search.tinyfish.ai?query=...`, header `X-API-Key`; reply {query, results: [{position,
// site_name, title, snippet, url, date?}], total_results, page}. Free at 30 searches a minute and 500 an hour,
// so the budget is `unmetered`. HTTP 402 means the day's free allowance is used up (the docs and the pricing page
// disagree on whether the wallet is charged past it): it rests the backend until the next 00:00 UTC. 429 is a
// rate limit, 401 a bad key.
// Status: exercised against the live API on 2026-11-17. `include_domains` was ignored there (off-site results came
// back), so `site` goes into the query as a `site:` operator, which held; the router filters by site as well.
import { nextUtcMidnight } from "../ledger/budget.ts";
import type { Backend, Failure, Outcome } from "../outcome.ts";
import { QUALITY } from "./quality.ts";
import { makeHits, objectsIn, type RawHit } from "./hit.ts";
import { fetchJson, warmConnection } from "./http.ts";

const ENDPOINT = "https://api.search.tinyfish.ai";

/** The day's allowance resets at 00:00 UTC: a 402 without a Retry-After rests the service until then. */
export function tinyfishFailure(failure: Failure, now = Date.now()): Failure {
  return failure.type === "quota" && failure.resumeAt === null ? { ...failure, resumeAt: nextUtcMidnight(now) } : failure;
}

export function tinyfishUrl(query: string, after: string | null, site: string | null): string {
  const params = new URLSearchParams({ query: site === null ? query : `${query} site:${site}` });
  if (after !== null) params.set("after_date", after);
  return `${ENDPOINT}?${params.toString()}`;
}

export function parseTinyfishResults(value: unknown, limit: number): RawHit[] | null {
  const results = (value as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return null;
  return objectsIn(results).slice(0, limit * 2).map((item) => ({ title: item.title, url: item.url, snippet: item.snippet, date: item.date }));
}

/** `keyOf` returns the key from the key store; the value is only ever sent as the `X-API-Key` header. */
export function createTinyfish(keyOf: () => string | undefined, fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "tinyfish",
    family: "tinyfish",
    specialties: [],
    general: true,
    semanticOnly: false,
    quality: QUALITY.tinyfish,
    budget: { type: "unmetered" },
    costOf: () => 1,
    enabled: () => (keyOf() ?? "") !== "",
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async search(req, signal): Promise<Outcome> {
      const key = keyOf() ?? "";
      if (key === "") return { type: "failed", transient: false, detail: "TINYFISH_API_KEY is not set" };
      const reply = await fetchJson(tinyfishUrl(req.query, req.after, req.site), {
        fetchImpl,
        signal,
        headers: { "x-api-key": key },
        quotaStatuses: [402],
      });
      if (reply.type !== "ok") return tinyfishFailure(reply);
      const raw = parseTinyfishResults(reply.value, req.maxResults);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "tinyfish", req.maxResults, req.site);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
