// Tavily Search REST API with the API key TAVILY_API_KEY (from the key store); disabled without it.
// Docs: https://docs.tavily.com/documentation/api-reference/endpoint/search (read 2026-11-17);
// credits: https://docs.tavily.com/documentation/api-credits (free plan: 1,000 credits a month,
// basic search = 1 credit). 429 = rate limit (Retry-After), 432/433 = plan or pay-as-you-go limit
// used up, 401 = bad key.
// Status: exercised against the live API on 2026-11-17 (one search with a key; hits parsed as documented).
import type { Backend, Outcome } from "../outcome.ts";
import { QUALITY } from "./quality.ts";
import { makeHits } from "./hit.ts";
import { fetchJson, warmConnection } from "./http.ts";
import { parseTavilyResults, tavilyArgs } from "./tavily-shared.ts";

const ENDPOINT = "https://api.tavily.com/search";
const MONTHLY_CREDITS = 1000;

/** `keyOf` returns the key from the key store; the value is only ever used as a bearer token. */
export function createTavily(keyOf: () => string | undefined, fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "tavily",
    family: "tavily",
    specialties: [],
    general: true,
    semanticOnly: false,
    quality: QUALITY.tavily,
    budget: { type: "monthly", limit: MONTHLY_CREDITS },
    costOf: () => 1,
    enabled: () => (keyOf() ?? "") !== "",
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async search(req, signal): Promise<Outcome> {
      const key = keyOf() ?? "";
      if (key === "") return { type: "failed", transient: false, detail: "TAVILY_API_KEY is not set" };
      const reply = await fetchJson(ENDPOINT, {
        fetchImpl,
        signal,
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: { ...tavilyArgs(req), search_depth: "basic", topic: "general" },
        quotaStatuses: [432, 433],
      });
      if (reply.type !== "ok") return reply;
      const raw = parseTavilyResults(reply.value, req.maxResults);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "tavily", req.maxResults, req.site);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
