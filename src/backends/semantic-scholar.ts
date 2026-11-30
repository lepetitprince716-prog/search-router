// Semantic Scholar Graph API paper search; first choice for `paper` queries.
// Docs: https://api.semanticscholar.org/api-docs/graph#tag/Paper-Data/operation/get_graph_get_paper_search
// Anonymous requests share one pool and are often answered 429: that is `throttled`, not a failure.
// An optional key (header `x-api-key`, https://www.semanticscholar.org/product/api, read 2026-11-29) gives its own
// pool of 1 request a second.
// Call shape: GET /graph/v1/paper/search?query&limit&fields=title,year,url,abstract,publicationDate
// [&publicationDateOrYear=YYYY-MM-DD:].
import type { Backend, Outcome, SearchRequest } from "../outcome.ts";
import { makeHits, objectsIn, truncate, type RawHit } from "./hit.ts";
import { fetchJson } from "./http.ts";
import { onSite } from "./site.ts";

const ENDPOINT = "https://api.semanticscholar.org/graph/v1/paper/search";
const MAX_QUERY_CHARS = 400;

export function semanticScholarUrl(req: SearchRequest): string {
  const params = new URLSearchParams({
    // The relevance endpoint takes plain text; quotes are not operators there.
    query: truncate(req.query.replace(/["“”]/g, ""), MAX_QUERY_CHARS),
    limit: String(Math.min(req.maxResults * 2, 100)),
    fields: "title,year,url,abstract,publicationDate",
  });
  if (req.after !== null) params.set("publicationDateOrYear", `${req.after}:`);
  return `${ENDPOINT}?${params}`;
}

export function parseSemanticScholarResults(value: unknown, site: string | null): RawHit[] | null {
  if (typeof value !== "object" || value === null) return null;
  const { data, total } = value as { data?: unknown; total?: unknown };
  // A reply with `total: 0` may omit `data`; anything else without `data` is malformed.
  if (data === undefined) return total === 0 ? [] : null;
  if (!Array.isArray(data)) return null;
  return onSite(
    objectsIn(data).map((item) => ({
      title: item.title,
      url: item.url,
      snippet: item.abstract,
      date: item.publicationDate,
    })),
    site,
  );
}

/** `keyOf` returns the optional key from the key store; it is read on every call. */
export function createSemanticScholar(keyOf: () => string | undefined = () => undefined, fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "semantic-scholar",
    family: "semantic-scholar",
    specialties: ["paper"],
    general: false,
    semanticOnly: false,
    quality: null,
    budget: { type: "unmetered" },
    costOf: () => 1,
    enabled: () => true,
    async search(req, signal): Promise<Outcome> {
      const key = keyOf() ?? "";
      const reply = await fetchJson(semanticScholarUrl(req), { fetchImpl, signal, ...(key === "" ? {} : { headers: { "x-api-key": key } }) });
      if (reply.type !== "ok") return reply;
      const raw = parseSemanticScholarResults(reply.value, req.site);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "semantic-scholar", req.maxResults);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
