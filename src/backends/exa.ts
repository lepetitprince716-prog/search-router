// Exa Search REST API with the API key EXA_API_KEY (from the key store); disabled without it. Retrieval is by meaning
// (`semanticOnly`), so it is first choice for `similar` queries and skipped for exact-string ones.
// Docs: https://docs.exa.ai/reference/search (read 2026-11-17): POST https://api.exa.ai/search,
// header `x-api-key`, body {query, type, numResults, includeDomains, startPublishedDate,
// contents: {highlights: {maxCharacters}}}; results[] {title, url, publishedDate, highlights[], text}.
// Status codes: 402 balance or spending budget used up, 429 rate limit, 401 bad key.
// Allowance: https://exa.ai/pricing (read 2026-11-17): $10 of free credit a month, "up to 2,500 Lite
// searches"; the budget below counts one credit per `lite` search. Highlights are billed as contents
// and are not counted, so the real allowance may be smaller: the 402 response is what is authoritative.
// Status: exercised against the live API on 2026-11-17 (one search with a key; hits parsed as documented).
import type { Backend, Outcome } from "../outcome.ts";
import { QUALITY } from "./quality.ts";
import { makeHits, objectsIn, truncate, type RawHit } from "./hit.ts";
import { fetchJson, warmConnection } from "./http.ts";

const ENDPOINT = "https://api.exa.ai/search";
const MONTHLY_SEARCHES = 2500;
const MAX_QUERY_CHARS = 400;

export function exaBody(query: string, maxResults: number, after: string | null, site: string | null): Record<string, unknown> {
  const body: Record<string, unknown> = {
    query: truncate(query, MAX_QUERY_CHARS),
    type: "lite",
    numResults: maxResults,
    contents: { highlights: { maxCharacters: 500 } },
  };
  if (after !== null) body.startPublishedDate = `${after}T00:00:00Z`;
  if (site !== null) body.includeDomains = [site];
  return body;
}

export function parseExaResults(value: unknown, limit: number): RawHit[] | null {
  const results = (value as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return null;
  return objectsIn(results).slice(0, limit * 2).map((item) => {
    const highlights = Array.isArray(item.highlights) ? item.highlights.filter((h) => typeof h === "string").join(" … ") : "";
    return { title: item.title, url: item.url, snippet: highlights !== "" ? highlights : item.text, date: item.publishedDate };
  });
}

/** `keyOf` returns the key from the key store. */
export function createExa(keyOf: () => string | undefined, fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "exa",
    family: "exa",
    specialties: ["similar"],
    general: true,
    semanticOnly: true,
    quality: QUALITY.exa,
    budget: { type: "monthly", limit: MONTHLY_SEARCHES },
    costOf: () => 1,
    enabled: () => (keyOf() ?? "") !== "",
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async search(req, signal): Promise<Outcome> {
      const key = keyOf() ?? "";
      if (key === "") return { type: "failed", transient: false, detail: "EXA_API_KEY is not set" };
      const reply = await fetchJson(ENDPOINT, {
        fetchImpl,
        signal,
        method: "POST",
        headers: { "x-api-key": key },
        body: exaBody(req.query, req.maxResults, req.after, req.site),
      });
      if (reply.type !== "ok") return reply;
      const raw = parseExaResults(reply.value, req.maxResults);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "exa", req.maxResults, req.site);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
