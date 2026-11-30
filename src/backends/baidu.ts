// Baidu web search through Qianfan AI search, `POST https://qianfan.baidubce.com/v2/ai_search/web_search`.
// Docs read 2026-11-29: https://cloud.baidu.com/doc/qianfan-api/s/Wmbq4z7e5 (updated 2026-11-11),
// gateway error codes https://cloud.baidu.com/doc/qianfan/s/Qmh4su56e (2026-11-07), pricing
// https://cloud.baidu.com/doc/qianfan/s/1mh4sv6c4 (2026-11-19: 1,500 free calls a month, released by the day).
// Header `Authorization: Bearer <QIANFAN_API_KEY>`. Body {messages: [{role: "user", content}], resource_type_filter:
// [{type: "web", top_k}], search_filter?}. Success {request_id, references: [{id, title, url, snippet?, content?, date?,
// type?, website?}]}. Some errors come as HTTP 200 with a `code` in the body (`InvalidArgument`, `InternalError`, 276003,
// 276004), and the code is a string in the schema but a number in the docs' own error sample, so the body is read first
// and `code` is accepted either way. `requestId` and `request_id` both occur and neither is needed.
// Not exercised against the live service: no account (registration needs a mainland China phone number).
import type { Backend, Failure, Outcome, SearchRequest } from "../outcome.ts";
import { ALL_KINDS, chineseQuery } from "./chinese.ts";
import { makeHits, objectsIn, type RawHit } from "./hit.ts";
import { fetchReply, jsonObject, warmConnection } from "./http.ts";
import { classifyHttp, retryAfterMs } from "./mcp.ts";

const ENDPOINT = "https://qianfan.baidubce.com/v2/ai_search/web_search";
const MAX_QUERY_UNITS = 72;
const MAX_TOP_K = 50;
const DAILY_CALLS = 50;
const DAY_MS = 86_400_000;
const SUCCESS_CODES: ReadonlySet<string> = new Set(["0", "200"]);

const WIDE = /[⺀-鿿가-힯＀-￯]/;

/** The service counts a CJK character as 2 units and cuts a query past 72: cut it here, at a whole character. */
export function fitQuery(query: string): string {
  let units = 0;
  let out = "";
  for (const char of query.replace(/\s+/g, " ").trim()) {
    units += WIDE.test(char) ? 2 : 1;
    if (units > MAX_QUERY_UNITS) break;
    out += char;
  }
  return out.trimEnd();
}

export function qianfanBody(req: SearchRequest, now = Date.now()): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  if (req.site !== null) filter.match = { site: [req.site] };
  // Both bounds are required or the filter does not apply (docs); the upper one is tomorrow so the time zone cannot cut today off.
  if (req.after !== null) filter.range = { page_time: { gte: req.after, lte: new Date(now + DAY_MS).toISOString().slice(0, 10) } };
  return {
    messages: [{ role: "user", content: fitQuery(req.query) }],
    resource_type_filter: [{ type: "web", top_k: Math.min(req.maxResults * 2, MAX_TOP_K) }],
    ...(Object.keys(filter).length === 0 ? {} : { search_filter: filter }),
  };
}

function codeOf(body: Record<string, unknown>): string | null {
  const { code } = body;
  if (typeof code === "string") return code.trim() === "" ? null : code.trim();
  return typeof code === "number" && Number.isFinite(code) ? String(code) : null;
}

function describe(code: string, body: Record<string, unknown>): string {
  const message = typeof body.message === "string" ? body.message.replace(/\s+/g, " ").trim() : "";
  return `Qianfan ${code}${message === "" ? "" : `: ${message}`}`.slice(0, 200);
}

/** A Qianfan error code as an outcome; null for a code this adapter does not know. */
export function qianfanCodeFailure(code: string, detail: string, headers: Headers | null = null): Failure | null {
  switch (code) {
    case "RATE_LIMIT_SEARCH_QPS":
    case "276001":
      return { type: "throttled", retryAfterMs: headers === null ? null : retryAfterMs(headers), detail };
    case "QUOTA_USER_DAILY_FREE":
    case "BILLING_INSUFFICIENT_BALANCE":
      return { type: "quota", resumeAt: null, detail };
    case "InvalidArgument":
    case "216001":
    case "216002":
    case "216007":
      return { type: "rejected", detail };
    case "216003":
    case "276002":
    case "276003":
    case "276004":
      return { type: "failed", transient: false, detail };
    case "InternalError":
    case "282000":
    case "282001":
    case "282002":
    case "282003":
      return { type: "failed", transient: true, detail };
    default:
      return null;
  }
}

export function parseQianfanResults(body: Record<string, unknown>, limit: number): RawHit[] | null {
  const { references } = body;
  if (references === undefined || references === null) return [];
  if (!Array.isArray(references)) return null;
  return objectsIn(references)
    .filter((item) => item.type === undefined || item.type === null || item.type === "web")
    .slice(0, limit * 2)
    .map((item) => ({
      title: item.title,
      url: item.url,
      snippet: typeof item.snippet === "string" && item.snippet.trim() !== "" ? item.snippet : item.content,
      date: item.date,
    }));
}

/** `keyOf` returns the key from the key store; the value is only ever sent as the bearer token. */
export function createBaidu(keyOf: () => string | undefined, fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "baidu",
    family: "baidu",
    specialties: ALL_KINDS,
    general: false,
    semanticOnly: false,
    quality: null,
    budget: { type: "daily", limit: DAILY_CALLS },
    costOf: () => 1,
    enabled: () => (keyOf() ?? "") !== "",
    fit: chineseQuery,
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async search(req, signal): Promise<Outcome> {
      const key = keyOf() ?? "";
      if (key === "") return { type: "failed", transient: false, detail: "QIANFAN_API_KEY is not set" };
      const reply = await fetchReply(ENDPOINT, {
        fetchImpl,
        signal,
        method: "POST",
        headers: { authorization: `Bearer ${key}`, accept: "application/json" },
        body: qianfanBody(req),
      });
      if (reply.type !== "reply") return reply;
      const body = jsonObject(reply.text);
      const code = body === null ? null : codeOf(body);
      if (reply.status < 200 || reply.status >= 300) {
        return (body !== null && code !== null ? qianfanCodeFailure(code, describe(code, body), reply.headers) : null) ?? classifyHttp(reply);
      }
      if (body === null) return { type: "failed", transient: true, detail: `reply is not a JSON object: ${reply.text.slice(0, 120).replace(/\s+/g, " ")}` };
      if (code !== null && !SUCCESS_CODES.has(code)) {
        const detail = describe(code, body);
        return qianfanCodeFailure(code, detail, reply.headers) ?? { type: "failed", transient: true, detail };
      }
      const raw = parseQianfanResults(body, req.maxResults);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "baidu", req.maxResults, req.site);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
