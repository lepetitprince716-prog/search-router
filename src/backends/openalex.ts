// OpenAlex works search; first choice for `paper` queries.
// Docs: https://docs.openalex.org/api-entities/works/search-works, and https://help.openalex.org/guides/authentication
// (read 2026-11-29). Call shape: GET /works?search&per-page&select&filter=from_publication_date:YYYY-MM-DD[&api_key].
// Every call spends credits: a `search=` call costs 10 of a daily budget of $0.10 without a key (about 100 searches) or
// $1 with a free key (about 1,000), resetting at 00:00 UTC. A 429 carries `reason`: `daily_budget` means the day's
// budget is spent; the per-second reasons (`requests_per_second`, `broad_boolean_query`, `wide_or_filter`,
// `semantic_search`) cost nothing and come with `Retry-After`.
// Abstracts arrive as `abstract_inverted_index` ({word: [positions]}) and are rebuilt into text.
import { nextUtcMidnight } from "../ledger/budget.ts";
import type { Backend, Budget, Failure, Outcome, SearchRequest } from "../outcome.ts";
import { makeHits, objectsIn, truncate, type RawHit } from "./hit.ts";
import { fetchReply, jsonObject, parseJsonBody, warmConnection, type RawReply } from "./http.ts";
import { classifyHttp, retryAfterMs } from "./mcp.ts";
import { matchesSite, onSite } from "./site.ts";

const ENDPOINT = "https://api.openalex.org/works";
const FIELDS = "id,doi,display_name,publication_date,primary_location,abstract_inverted_index";
const MAX_QUERY_CHARS = 400;
const DAILY_SEARCHES_KEYLESS = 100;
const DAILY_SEARCHES_KEYED = 1000;

export function openAlexUrl(req: SearchRequest, key = ""): string {
  const params = new URLSearchParams({
    search: truncate(req.query, MAX_QUERY_CHARS),
    "per-page": String(Math.min(req.maxResults * 2, 50)),
    select: FIELDS,
  });
  if (req.after !== null) params.set("filter", `from_publication_date:${req.after}`);
  if (key !== "") params.set("api_key", key);
  return `${ENDPOINT}?${params}`;
}

/** Text from an inverted index; "" when the index is missing or malformed. */
export function abstractText(index: unknown): string {
  if (typeof index !== "object" || index === null) return "";
  const words: string[] = [];
  for (const [word, positions] of Object.entries(index)) {
    if (!Array.isArray(positions)) continue;
    for (const position of positions) {
      if (Number.isInteger(position) && position >= 0 && position < 100_000) words[position as number] = word;
    }
  }
  return words.filter((w) => w !== undefined).join(" ");
}

export function parseOpenAlexResults(value: unknown, site: string | null): RawHit[] | null {
  const results = (value as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return null;
  const raws = objectsIn(results).map((item) => {
    const location = item.primary_location as { landing_page_url?: unknown } | null | undefined;
    const landing = location?.landing_page_url;
    const doi = typeof item.doi === "string" && item.doi !== "" ? item.doi : null;
    return {
      title: item.display_name,
      // Return the publisher URL itself so the executor's site filter also keeps the hit.
      url: site !== null && matchesSite(landing, site) ? landing : (doi ?? landing ?? item.id),
      snippet: abstractText(item.abstract_inverted_index),
      date: item.publication_date,
    };
  });
  return onSite(raws, site);
}

/** A 429 is read by its `reason`: the day's budget spent rests the backend until 00:00 UTC, any other reason is a short throttle. */
export function openAlexFailure(reply: RawReply, now = Date.now()): Failure {
  const generic = classifyHttp(reply);
  if (reply.status !== 429) return generic;
  const reason = jsonObject(reply.text)?.reason;
  if (reason === "daily_budget") return { type: "quota", resumeAt: nextUtcMidnight(now), detail: generic.detail };
  if (typeof reason === "string") {
    return { type: "throttled", retryAfterMs: retryAfterMs(reply.headers, now), detail: generic.detail };
  }
  return generic;
}

/** `keyOf` returns the optional key from the key store; it is read on every call and sent as `api_key`. */
export function createOpenAlex(keyOf: () => string | undefined = () => undefined, fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "openalex",
    family: "openalex",
    specialties: ["paper"],
    general: false,
    semanticOnly: false,
    quality: null,
    get budget(): Budget {
      return { type: "daily", limit: (keyOf() ?? "") === "" ? DAILY_SEARCHES_KEYLESS : DAILY_SEARCHES_KEYED };
    },
    costOf: () => 1,
    enabled: () => true,
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async search(req, signal): Promise<Outcome> {
      const reply = await fetchReply(openAlexUrl(req, keyOf() ?? ""), { fetchImpl, signal, headers: { accept: "application/json" } });
      if (reply.type !== "reply") return reply;
      if (reply.status < 200 || reply.status >= 300) return openAlexFailure(reply);
      const body = parseJsonBody(reply.text);
      if (body.type !== "ok") return body;
      const raw = parseOpenAlexResults(body.value, req.site);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "openalex", req.maxResults);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
