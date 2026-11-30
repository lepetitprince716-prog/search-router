// Stack Overflow questions and answers through the Stack Exchange API 2.3 excerpt search; first choice for `error` queries.
// Docs read 2026-11-29: https://api.stackexchange.com/docs/excerpt-search, /docs/errors, /docs/throttle, /docs/compression,
// https://stackapps.com/help/api-authentication and https://stackapps.com/questions/67/how-api-keys-work-faq.
// Call shape: GET /2.3/search/excerpts?q&site=stackoverflow&sort=relevance&order=desc&pagesize[&fromdate][&key].
// Every API error is HTTP 400 with {error_id, error_name, error_message}. Replies are gzip, which `fetch` undoes.
// The key goes in the `key` query parameter (the help article); the authentication page says a bearer header, and
// which form the server accepts today is unverified.
import type { Backend, Budget, Failure, Outcome, SearchRequest } from "../outcome.ts";
import { makeHits, objectsIn, truncate, type RawHit } from "./hit.ts";
import { fetchReply, parseJsonBody, warmConnection, type RawReply } from "./http.ts";
import { classifyHttp } from "./mcp.ts";

const ENDPOINT = "https://api.stackexchange.com/2.3/search/excerpts";
const QUESTION_URL = "https://stackoverflow.com/questions/";
const MAX_QUERY_CHARS = 400;
const KEYLESS_DAILY_REQUESTS = 300;
const KEYED_DAILY_REQUESTS = 10_000;

export function stackExchangeUrl(req: SearchRequest, key: string): string {
  const params = new URLSearchParams({
    q: truncate(req.query, MAX_QUERY_CHARS),
    site: "stackoverflow",
    sort: "relevance",
    order: "desc",
    pagesize: String(Math.min(req.maxResults * 2, 100)),
  });
  if (req.after !== null) params.set("fromdate", String(Math.floor(Date.parse(`${req.after}T00:00:00Z`) / 1000)));
  if (key !== "") params.set("key", key);
  return `${ENDPOINT}?${params}`;
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Text of an excerpt or title: markup (the highlight spans) removed first, then HTML entities decoded. */
export function stackExchangeText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:#(\d{1,6})|#x([0-9a-f]{1,5})|([a-z]+));/gi, (whole, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (name !== undefined) return ENTITIES[name.toLowerCase()] ?? whole;
      const code = dec !== undefined ? Number(dec) : Number.parseInt(hex ?? "", 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
}

function isoDay(seconds: unknown): string | null {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString().slice(0, 10) : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** One hit per question: an answer and its question share a URL, and the first (best ranked) item wins. */
export function parseStackExchangeResults(value: unknown, limit: number): RawHit[] | null {
  const items = (value as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return null;
  const seen = new Set<number>();
  const out: RawHit[] = [];
  for (const item of objectsIn(items)) {
    const id = item.question_id;
    if (typeof id !== "number" || !Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    const answers = count(item.answer_count);
    const score = count(item.score);
    const isAnswer = item.item_type === "answer";
    const facts = [
      isAnswer ? "Answer" : "Question",
      ...(!isAnswer && answers !== null ? [`${answers} ${answers === 1 ? "answer" : "answers"}${item.has_accepted_answer === true ? ", one accepted" : ""}`] : []),
      ...(score !== null ? [`score ${score}`] : []),
    ];
    const excerpt = typeof item.excerpt === "string" ? stackExchangeText(item.excerpt) : "";
    out.push({
      title: typeof item.title === "string" ? stackExchangeText(item.title) : "",
      url: `${QUESTION_URL}${id}`,
      snippet: `${facts.join(", ")}. ${excerpt}`,
      date: isoDay(item.last_activity_date) ?? isoDay(item.creation_date),
    });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * The failure an API error body stands for, or null when it names none this adapter reads. `throttle_violation` says
 * in its message how long the address is blocked ("more requests available in 68492 seconds"): that is the day's
 * allowance used up; without a number it is a short throttle (for example a violated `backoff`).
 */
export function stackExchangeFailure(body: unknown, now = Date.now()): Failure | null {
  if (typeof body !== "object" || body === null) return null;
  const { error_name: name, error_message: message } = body as { error_name?: unknown; error_message?: unknown };
  const text = typeof message === "string" ? message : "";
  const detail = `${String(name)}: ${text}`.replace(/\s+/g, " ").trim().slice(0, 200);
  if (name === "throttle_violation") {
    const seconds = /(\d+)\s+seconds?/i.exec(text);
    return seconds === null ? { type: "throttled", retryAfterMs: null, detail } : { type: "quota", resumeAt: now + Number(seconds[1]) * 1000, detail };
  }
  if (name === "temporarily_unavailable" || name === "internal_error") return { type: "failed", transient: true, detail };
  if (name === "bad_parameter") return { type: "rejected", detail };
  return null;
}

export function stackExchangeError(reply: RawReply, now = Date.now()): Failure {
  const body = reply.status === 400 ? parseJsonBody(reply.text) : null;
  return (body?.type === "ok" ? stackExchangeFailure(body.value, now) : null) ?? classifyHttp(reply);
}

/** `keyOf` returns the app key from the key store; it is read on every call and travels in the request URL. */
export function createStackExchange(keyOf: () => string | undefined = () => undefined, fetchImpl: typeof fetch = fetch): Backend {
  const keyed = (): boolean => (keyOf() ?? "") !== "";
  return {
    id: "stackexchange",
    family: "stackexchange",
    specialties: ["error"],
    general: false,
    semanticOnly: false,
    quality: null,
    get budget(): Budget {
      return { type: "daily", limit: keyed() ? KEYED_DAILY_REQUESTS : KEYLESS_DAILY_REQUESTS };
    },
    costOf: () => 1,
    enabled: () => true,
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async search(req, signal): Promise<Outcome> {
      const key = keyOf() ?? "";
      const reply = await fetchReply(stackExchangeUrl(req, key), { fetchImpl, signal, headers: { accept: "application/json" } });
      if (reply.type !== "reply") return withoutKey(reply, key);
      if (reply.status < 200 || reply.status >= 300) return withoutKey(stackExchangeError(reply), key);
      const body = parseJsonBody(reply.text);
      if (body.type !== "ok") return body;
      const raw = parseStackExchangeResults(body.value, req.maxResults);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "stackexchange", req.maxResults, req.site);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}

/** A transport error message can quote the request URL, which carries the key. */
function withoutKey<T extends Failure>(failure: T, key: string): T {
  return key === "" ? failure : { ...failure, detail: failure.detail.replaceAll(key, "[key]") };
}
