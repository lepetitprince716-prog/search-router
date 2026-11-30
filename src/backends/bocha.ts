// Bocha web search, `POST https://api.bocha.cn/v1/web-search`.
// Docs read 2026-11-29: https://docs.bocha.cn/api/web-search, https://docs.bocha.cn/error-codes,
// https://docs.bocha.cn/pricing. Header `Authorization: Bearer <BOCHA_API_KEY>`. Body {query, count (1..50), freshness?
// (`noLimit`, `oneDay`, `oneWeek`, `oneMonth`, `oneYear`, `YYYY-MM-DD` or `YYYY-MM-DD..YYYY-MM-DD`), include? (domains
// joined with `|` or `,`, at most 100), summary?}. Success {code: 200, log_id, msg, data: {webPages: {value: [{name, url,
// snippet, summary?, siteName, datePublished}]}}}; `dateLastCrawled` holds the publication time in UTC+8 by the docs'
// own account, so `datePublished` is read. Errors are HTTP statuses with {code: "<status>", message, log_id}: 400
// parameters, 401 key, 403 balance ("not enough money"), 404 path, 429 QPS, QPM or QPD, 500 server.
// A new account gets a trial pack of 1,000 calls, then CNY 0.036 a call from a prepaid balance (about $0.005): `paid`.
// Not exercised against the live service: no account.
import type { Backend, Failure, Outcome, SearchRequest } from "../outcome.ts";
import { ALL_KINDS, chineseQuery } from "./chinese.ts";
import { makeHits, objectsIn, type RawHit } from "./hit.ts";
import { fetchText, jsonObject, warmConnection } from "./http.ts";

const ENDPOINT = "https://api.bocha.cn/v1/web-search";
const MAX_COUNT = 50;
const USD_PER_CALL = 0.005;
const DAY_MS = 86_400_000;

export function bochaBody(req: SearchRequest, now = Date.now()): Record<string, unknown> {
  return {
    query: req.query.replace(/\s+/g, " ").trim(),
    count: Math.min(req.maxResults * 2, MAX_COUNT),
    ...(req.after === null ? {} : { freshness: `${req.after}..${new Date(now + DAY_MS).toISOString().slice(0, 10)}` }),
    ...(req.site === null ? {} : { include: req.site }),
  };
}

export function parseBochaResults(body: Record<string, unknown>, limit: number): RawHit[] | null {
  const data = body.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const webPages = (data as { webPages?: unknown }).webPages;
  // A search with nothing found may carry `webPages: null` or leave it out.
  if (webPages === undefined || webPages === null) return [];
  if (typeof webPages !== "object" || Array.isArray(webPages)) return null;
  const value = (webPages as { value?: unknown }).value;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  return objectsIn(value)
    .slice(0, limit * 2)
    .map((item) => ({ title: item.name, url: item.url, snippet: item.snippet, date: item.datePublished }));
}

/** The error `code` in the body of an HTTP 200 is the HTTP status the service would have sent; null when the body reports success. */
export function bochaBodyFailure(body: Record<string, unknown>): Failure | null {
  const raw = body.code;
  const code = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : null;
  if (code === null || code === 200) return null;
  const message = typeof body.message === "string" ? body.message : typeof body.msg === "string" ? body.msg : "";
  const detail = `Bocha ${code}${message === "" ? "" : `: ${message.replace(/\s+/g, " ").trim()}`}`.slice(0, 200);
  if (code === 403) return { type: "quota", resumeAt: null, detail };
  if (code === 429) return { type: "throttled", retryAfterMs: null, detail };
  if (code === 400 || code === 404 || code === 422) return { type: "rejected", detail };
  if (code === 401) return { type: "failed", transient: false, detail };
  return { type: "failed", transient: true, detail };
}

/** `keyOf` returns the key from the key store; the value is only ever sent as the bearer token. */
export function createBocha(keyOf: () => string | undefined, fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "bocha",
    family: "bocha",
    specialties: ALL_KINDS,
    general: false,
    semanticOnly: false,
    quality: null,
    budget: { type: "paid", usdPerCall: USD_PER_CALL },
    costOf: () => 1,
    enabled: () => (keyOf() ?? "") !== "",
    fit: chineseQuery,
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async search(req, signal): Promise<Outcome> {
      const key = keyOf() ?? "";
      if (key === "") return { type: "failed", transient: false, detail: "BOCHA_API_KEY is not set" };
      const reply = await fetchText(ENDPOINT, {
        fetchImpl,
        signal,
        method: "POST",
        headers: { authorization: `Bearer ${key}`, accept: "application/json" },
        body: bochaBody(req),
        quotaStatuses: [403],
      });
      if (reply.type !== "ok") return reply;
      const body = jsonObject(reply.text);
      if (body === null) return { type: "failed", transient: true, detail: `reply is not a JSON object: ${reply.text.slice(0, 120).replace(/\s+/g, " ")}` };
      const failure = bochaBodyFailure(body);
      if (failure !== null) return failure;
      const raw = parseBochaResults(body, req.maxResults);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "bocha", req.maxResults, req.site);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
