// DeepSeek Search API (the standalone one, not the `deepseek_web_search` server tool) with the key
// DEEPSEEK_API_KEY (from the key store); disabled without it.
// Docs: https://api-docs.deepseek.com/guides/search/ (read 2026-11-17): `POST https://api.deepseek.com/v1/tools/search`,
// bearer key, body {query (1..128 characters, operators `site:`, `after:` allowed inside it), count (1..50)};
// reply {results: [{rerank_score, title, url, snippet, summary, content, site_name, date, authority}]}; no match
// is HTTP 200 with an empty array. Billing: $0.75 per 1,000 successful requests, no free allowance, so the budget
// is `paid`. Statuses: 402 no balance (not transient: nothing helps until the account is topped up), 429 over the
// account's 100 requests a second, 401 bad key, 400 bad request.
// Status: exercised against the live API on 2026-11-17 (one search with a key; hits parsed as documented).
import type { Backend, Outcome, SearchRequest } from "../outcome.ts";
import { QUALITY } from "./quality.ts";
import { makeHits, objectsIn, type RawHit } from "./hit.ts";
import { fetchJson, warmConnection } from "./http.ts";

const ENDPOINT = "https://api.deepseek.com/v1/tools/search";
const USD_PER_CALL = 0.00075;
const MAX_QUERY_CHARS = 128;

/** The query with its operators, cut to the API's 128 characters; the operators stay whole and the text gives way. */
export function deepseekQuery(req: SearchRequest): string {
  const operators = [req.site === null ? "" : ` site:${req.site}`, req.after === null ? "" : ` after:${req.after}`].join("");
  const room = Math.max(1, MAX_QUERY_CHARS - Array.from(operators).length);
  const text = Array.from(req.query).slice(0, room).join("").trim();
  return Array.from(`${text}${operators}`).slice(0, MAX_QUERY_CHARS).join("");
}

export function parseDeepseekResults(value: unknown, limit: number): RawHit[] | null {
  const results = (value as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return null;
  return objectsIn(results).slice(0, limit * 2).map((item) => ({
    title: item.title,
    url: item.url,
    snippet: typeof item.snippet === "string" && item.snippet.trim() !== "" ? item.snippet : item.summary,
    date: item.date,
  }));
}

/** `keyOf` returns the key from the key store; the value is only ever sent as the bearer token. */
export function createDeepseek(keyOf: () => string | undefined, fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "deepseek",
    family: "deepseek",
    specialties: [],
    general: true,
    semanticOnly: false,
    quality: QUALITY.deepseek,
    budget: { type: "paid", usdPerCall: USD_PER_CALL },
    costOf: () => USD_PER_CALL,
    enabled: () => (keyOf() ?? "") !== "",
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async search(req, signal): Promise<Outcome> {
      const key = keyOf() ?? "";
      if (key === "") return { type: "failed", transient: false, detail: "DEEPSEEK_API_KEY is not set" };
      const reply = await fetchJson(ENDPOINT, {
        fetchImpl,
        signal,
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: { query: deepseekQuery(req), count: req.maxResults },
        permanentStatuses: [402],
      });
      if (reply.type !== "ok") return reply;
      const raw = parseDeepseekResults(reply.value, req.maxResults);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "deepseek", req.maxResults, req.site);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
