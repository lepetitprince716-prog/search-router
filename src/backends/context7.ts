// Context7 documentation search; first choice for `docs` queries that carry a technical cue.
// Docs read 2026-11-29: https://context7.com/docs/api-guide (headers, rate limits, status codes),
// https://context7.com/openapi.json (`/v3/search`, 404 `no_documentation_found`, 503 `search_failed`) and
// https://context7.com/plans (free plan: 1,000 calls a month).
// Call shape: GET /api/v3/search?query&type=json, optional `Authorization: Bearer <key>` (`ctx7sk-...`).
// Without a key the limits are low and not published, so the budget is `unknown`.
// Unverified: the `/v3/search` JSON schema was past the cut of the OpenAPI text read; this adapter follows the
// `infoSnippets` and `codeSnippets` shape of the `/v2/context` example and the SPEC.
import type { Backend, Budget, Outcome, SearchRequest } from "../outcome.ts";
import { technicalCue } from "../query/fit.ts";
import { makeHits, objectsIn, truncate, type RawHit } from "./hit.ts";
import { fetchReply, parseJsonBody, warmConnection, type RawReply } from "./http.ts";
import { classifyHttp, retryAfterMs } from "./mcp.ts";

const ENDPOINT = "https://context7.com/api/v3/search";
const MONTHLY_CALLS = 1000;
const MAX_QUERY_CHARS = 400;
const CODE_CHARS = 300;

export function context7Url(req: SearchRequest): string {
  return `${ENDPOINT}?${new URLSearchParams({ query: truncate(req.query, MAX_QUERY_CHARS), type: "json" })}`;
}

interface Ranked {
  rank: number;
  hit: RawHit;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function rankOf(item: Record<string, unknown>): number {
  return typeof item.rank === "number" && Number.isFinite(item.rank) ? item.rank : Number.POSITIVE_INFINITY;
}

function firstCode(codeList: unknown): string {
  if (!Array.isArray(codeList)) return "";
  for (const entry of objectsIn(codeList)) {
    const code = textOf(entry.code);
    if (code !== "") return truncate(code, CODE_CHARS);
  }
  return "";
}

/**
 * Documentation passages and code examples as one list in the service's rank order. A page and its examples have
 * ids that differ only in a fragment, which the merge ignores, so one hit per address is kept here.
 */
export function parseContext7Results(value: unknown, limit: number): RawHit[] | null {
  const body = value as { infoSnippets?: unknown; codeSnippets?: unknown } | null;
  if (typeof body !== "object" || body === null || (!Array.isArray(body.infoSnippets) && !Array.isArray(body.codeSnippets))) return null;
  const ranked: Ranked[] = [];
  for (const item of Array.isArray(body.infoSnippets) ? objectsIn(body.infoSnippets) : []) {
    ranked.push({ rank: rankOf(item), hit: { title: textOf(item.breadcrumb), url: item.pageId, snippet: item.content, date: null } });
  }
  for (const item of Array.isArray(body.codeSnippets) ? objectsIn(body.codeSnippets) : []) {
    const snippet = [textOf(item.codeDescription), firstCode(item.codeList)].filter((part) => part !== "").join(" ");
    ranked.push({ rank: rankOf(item), hit: { title: textOf(item.codeTitle) || textOf(item.pageTitle), url: item.codeId, snippet, date: null } });
  }
  ranked.sort((a, b) => a.rank - b.rank);
  const seen = new Set<string>();
  const out: RawHit[] = [];
  for (const { hit } of ranked) {
    if (typeof hit.url !== "string") continue;
    const page = hit.url.split("#")[0]!;
    if (seen.has(page)) continue;
    seen.add(page);
    out.push(hit);
    if (out.length >= limit * 2) break;
  }
  return out;
}

/**
 * The outcome a reply stands for when the generic rules read it wrong, or null. A 404 whose error is
 * `no_documentation_found` is an empty result; any other 404 is about the request. A 429 that reports nothing
 * left (`RateLimit-Remaining: 0`) is the allowance used up, until `Retry-After` or `RateLimit-Reset` (a Unix time)
 * says it is back: the window may be a minute or a month, and the reset time bounds the cooldown either way.
 */
export function context7Error(reply: RawReply, now = Date.now()): Outcome | null {
  if (reply.status === 404) {
    const body = parseJsonBody(reply.text);
    return body.type === "ok" && (body.value as { error?: unknown } | null)?.error === "no_documentation_found" ? { type: "empty" } : null;
  }
  if (reply.status === 429 && reply.headers.get("ratelimit-remaining")?.trim() === "0") {
    const wait = retryAfterMs(reply.headers, now);
    const reset = Number(reply.headers.get("ratelimit-reset"));
    const resumeAt = wait !== null ? now + wait : Number.isFinite(reset) && reset * 1000 > now ? reset * 1000 : null;
    return { type: "quota", resumeAt, detail: `HTTP 429: ${reply.text.replace(/\s+/g, " ").trim().slice(0, 160)}` };
  }
  return null;
}

/** `keyOf` returns CONTEXT7_API_KEY from the key store; it is read on every call and only sent as the bearer header. */
export function createContext7(keyOf: () => string | undefined = () => undefined, fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "context7",
    family: "context7",
    specialties: ["docs"],
    general: false,
    semanticOnly: false,
    quality: null,
    get budget(): Budget {
      return (keyOf() ?? "") !== "" ? { type: "monthly", limit: MONTHLY_CALLS } : { type: "unknown" };
    },
    costOf: () => 1,
    enabled: () => true,
    fit: (req) => technicalCue(req.query),
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async search(req, signal): Promise<Outcome> {
      const key = keyOf() ?? "";
      const reply = await fetchReply(context7Url(req), {
        fetchImpl,
        signal,
        headers: { accept: "application/json", ...(key === "" ? null : { authorization: `Bearer ${key}` }) },
      });
      if (reply.type !== "reply") return reply;
      if (reply.status < 200 || reply.status >= 300) return context7Error(reply) ?? classifyHttp(reply);
      const body = parseJsonBody(reply.text);
      if (body.type !== "ok") return body;
      const raw = parseContext7Results(body.value, req.maxResults);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "context7", req.maxResults, req.site);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
