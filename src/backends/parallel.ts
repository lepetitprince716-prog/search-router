// Parallel Search. Without a key: the keyless MCP endpoint, free limit not published, budget `unknown`.
// Docs: https://docs.parallel.ai (Search MCP). Call shape measured 2026-11-17: `initialize` (returns
// Mcp-Session-Id), `notifications/initialized`, then `tools/call` `web_search` {objective, search_queries[], session_id}.
// With PARALLEL_API_KEY (from the key store): the REST API, `POST https://api.parallel.ai/v1/search`, header
// `x-api-key`, body {objective, search_queries[], mode: "fast"}; reply {results: [{url, title, publish_date,
// excerpts[]}], ...}. Docs: https://docs.parallel.ai/search/search-quickstart and /search/modes (read 2026-11-17).
// The free credit is $5 a month and `fast` costs $1 per 1,000 requests: budget `monthly`, 5,000.
// Status: the REST path was exercised against the live API on 2026-11-17 (one search with a key; 8 hits with dates).
import type { Backend, Budget, Outcome, SearchRequest } from "../outcome.ts";
import { QUALITY } from "./quality.ts";
import { makeHits, objectsIn, type RawHit } from "./hit.ts";
import { fetchJson, warmConnection } from "./http.ts";
import { McpClient } from "./mcp.ts";

export const MCP_URL = "https://search.parallel.ai/mcp";
const REST_ENDPOINT = "https://api.parallel.ai/v1/search";
const MONTHLY_REQUESTS = 5000;

/** The tool forbids quoted phrases in `search_queries`. */
export function parallelQueries(req: SearchRequest): string[] {
  const plain = req.query.replace(/["“”]/g, "").replace(/\s+/g, " ").trim();
  return [req.site === null ? plain : `${plain} site:${req.site}`];
}

export function parallelObjective(req: SearchRequest): string {
  const parts = [req.query];
  if (req.after !== null) parts.push(`Only results published on or after ${req.after}.`);
  if (req.site !== null) parts.push(`Prefer results from ${req.site}.`);
  return parts.join(" ");
}

export function parseParallelResults(value: unknown, limit: number): RawHit[] | null {
  const results = (value as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return null;
  return objectsIn(results).slice(0, limit * 2).map((item) => ({
    title: item.title,
    url: item.url,
    snippet: Array.isArray(item.excerpts) ? item.excerpts.filter((e) => typeof e === "string").join(" ") : "",
    date: item.publish_date,
  }));
}

/**
 * `keyOf` returns the key from the key store. A key switches the backend to the REST API and its monthly budget;
 * the key is read on every call, so a `key set` in a long-lived server takes effect at once.
 */
export function createParallel(
  keyOf: () => string | undefined = () => undefined,
  client: McpClient = new McpClient({ url: MCP_URL, session: true }),
  fetchImpl: typeof fetch = fetch,
): Backend {
  // Used by the free tier for rate limiting; stable for the life of this process.
  const sessionId = crypto.randomUUID();
  const keyed = (): boolean => (keyOf() ?? "") !== "";
  return {
    id: "parallel",
    family: "parallel",
    specialties: [],
    general: true,
    semanticOnly: false,
    quality: QUALITY.parallel,
    get budget(): Budget {
      return keyed() ? { type: "monthly", limit: MONTHLY_REQUESTS } : { type: "unknown" };
    },
    get sharedWith(): readonly string[] {
      return keyed() ? ["parallel-fetch"] : [];
    },
    costOf: () => 1,
    enabled: () => true,
    warm: () => (keyed() ? warmConnection(REST_ENDPOINT, fetchImpl) : client.warm()),
    async search(req, signal): Promise<Outcome> {
      const key = keyOf() ?? "";
      const reply =
        key === ""
          ? await client.callTool(
              "web_search",
              { objective: parallelObjective(req), search_queries: parallelQueries(req), session_id: sessionId },
              signal,
            )
          : await fetchJson(REST_ENDPOINT, {
              fetchImpl,
              signal,
              method: "POST",
              headers: { "x-api-key": key },
              body: { objective: parallelObjective(req), search_queries: parallelQueries(req), mode: "fast" },
            });
      if (reply.type !== "ok") return reply;
      const raw = parseParallelResults(reply.value, req.maxResults);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "parallel", req.maxResults, req.site);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
