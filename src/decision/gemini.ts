// Gemini Decision 1 (`gemini-decision-1`) over the `input` request format.
// Docs: https://aistudio.google.com/docs/decisions-api, https://aistudio.google.com/docs/api-errors,
// https://aistudio.google.com/docs/rate-limits (read 2026-11-29).
import { classifyHttp, retryAfterMs } from "../backends/mcp.ts";
import type { DecisionProvider, ProviderFailure } from "./provider.ts";
import { wireQuestions, type QuestionSet } from "./questions.ts";
import type { HttpReply } from "./transport.ts";

/** `error.code` strings of an HTTP 400 that refuses the text for its content; any other 400 is a client error. */
const CONTENT_BLOCK_CODES: ReadonlySet<string> = new Set(["safety", "prohibited_content", "blocklist", "image_safety", "content_blocked"]);

/** Google resets the free tier at midnight in this zone. */
const QUOTA_RESET_ZONE = "America/Los_Angeles";

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function zoneOffsetMs(ts: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(ts));
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/** The next local midnight in `timeZone` after `now`, as epoch milliseconds; a daylight-saving change is allowed for. */
export function nextMidnightIn(timeZone: string, now: number): number {
  const local = new Date(now + zoneOffsetMs(now, timeZone));
  const target = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1);
  const guess = target - zoneOffsetMs(now, timeZone);
  return target - zoneOffsetMs(guess, timeZone);
}

/** `RetryInfo.retryDelay` ("29s", "1.5s") of the legacy numeric envelope. */
function retryDelayMs(error: Record<string, unknown> | null): number | null {
  const details = Array.isArray(error?.details) ? error.details : [];
  for (const item of details) {
    const delay = asRecord(item)?.retryDelay;
    const m = typeof delay === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(delay) : null;
    if (m) return Math.round(Number(m[1]) * 1000);
  }
  return null;
}

function quotaIds(error: Record<string, unknown> | null): string[] {
  const details = Array.isArray(error?.details) ? error.details : [];
  return details.flatMap((item) => {
    const violations = asRecord(item)?.violations;
    return Array.isArray(violations) ? violations.map((v) => asRecord(v)?.quotaId).filter((id): id is string => typeof id === "string") : [];
  });
}

/**
 * Both envelopes are read: the current one names the error in a snake_case `error.code`; the legacy one has a numeric
 * `code`, `status: "RESOURCE_EXHAUSTED"` and `QuotaFailure` quota ids. Which one `/v1beta/decisions` sends on a 429 is
 * not documented. A legacy quota message says "Quota exceeded" even for a per-minute limit, so it is read before the
 * generic rules, which would call it `quota`.
 */
export function geminiFailure(reply: HttpReply, now: number): ProviderFailure {
  const error = asRecord(asRecord(reply.json)?.error);
  const code = error?.code;
  const message = typeof error?.message === "string" ? error.message : reply.text;
  const detail = `HTTP ${reply.status}: ${message.replace(/\s+/g, " ").trim().slice(0, 160)}`;
  const throttled = (): ProviderFailure => ({ type: "throttled", retryAfterMs: retryDelayMs(error) ?? retryAfterMs(reply.headers, now), detail });
  const quota = (): ProviderFailure => ({ type: "quota", resumeAt: nextMidnightIn(QUOTA_RESET_ZONE, now), detail });

  if (reply.status === 400 && typeof code === "string" && CONTENT_BLOCK_CODES.has(code)) return { type: "blocked", detail };
  if (code === "rate_limit_exceeded" || code === "too_many_requests") return throttled();
  if (code === "quota_exceeded") return quota();
  const ids = quotaIds(error);
  if (error?.status === "RESOURCE_EXHAUSTED" || ids.length > 0) {
    return ids.some((id) => id.includes("PerDay")) ? quota() : throttled();
  }
  return classifyHttp(reply);
}

export const GEMINI: DecisionProvider = {
  id: "gemini",
  ledgerId: "gemini-decision",
  keyName: "GEMINI_API_KEY",
  budget: { type: "daily", limit: 10_000 },
  endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions",
  models: ["gemini-decision-1"],
  request: (model: string, set: QuestionSet<unknown>, key: string) => ({
    headers: { "x-goog-api-key": key },
    body: {
      model,
      input: set.context,
      questions: wireQuestions(set.questions, (yes, no) => ({ true_description: yes, false_description: no })),
    },
  }),
  failure: geminiFailure,
};
