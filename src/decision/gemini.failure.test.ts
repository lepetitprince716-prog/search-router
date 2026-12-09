import { describe, expect, test } from "bun:test";
import { geminiFailure, nextMidnightIn } from "./gemini.ts";
import type { HttpReply } from "./transport.ts";

const PACIFIC = "America/Los_Angeles";
// 2026-11-29 07:30 PST.
const NOW = Date.UTC(2026, 10, 29, 15, 30);
const NEXT_PACIFIC_MIDNIGHT = Date.UTC(2026, 10, 30, 8);

const reply = (status: number, json: unknown, headers: Record<string, string> = {}): HttpReply => ({
  status,
  headers: new Headers(headers),
  text: JSON.stringify(json),
  json,
});

// guessed (not recorded): the current error envelope {error: {code, message}} with snake_case codes assumed from https://aistudio.google.com/docs/api-errors; none of these errors is provoked on purpose, and the message is a placeholder.
const snake = (status: number, code: string, message = "synthetic message", headers: Record<string, string> = {}) =>
  reply(status, { error: { code, message } }, headers);

// guessed (not recorded): the legacy numeric envelope (status RESOURCE_EXHAUSTED, QuotaFailure and RetryInfo details); which envelope /v1beta/decisions sends on a 429 is not documented (https://aistudio.google.com/docs/rate-limits),
// and a limit is not provoked on purpose. The quota ids, the metric and the limit value are assumed.
const legacy = (quotaId: string | null, retryDelay: string | null, headers: Record<string, string> = {}) => {
  const details: unknown[] = [];
  if (quotaId !== null) {
    details.push({
      "@type": "type.googleapis.com/google.rpc.QuotaFailure",
      violations: [
        {
          quotaMetric: "generativelanguage.googleapis.com/generate_requests_per_model",
          quotaId,
          quotaDimensions: { location: "global", model: "gemini-decision-1" },
          quotaValue: "200",
        },
      ],
    });
  }
  details.push({ "@type": "type.googleapis.com/google.rpc.Help", links: [{ description: "Learn more", url: "https://ai.google.dev/gemini-api/docs/rate-limits" }] });
  if (retryDelay !== null) details.push({ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay });
  return reply(
    429,
    { error: { code: 429, message: "Quota exceeded for metric: generate_requests_per_model, limit: 200", status: "RESOURCE_EXHAUSTED", details } },
    headers,
  );
};

describe("nextMidnightIn the US Pacific zone", () => {
  test.each([
    ["standard time", NOW, NEXT_PACIFIC_MIDNIGHT],
    ["daylight time", Date.UTC(2026, 6, 15, 12), Date.UTC(2026, 6, 16, 7)],
    ["exactly at midnight: the next one", NEXT_PACIFIC_MIDNIGHT, Date.UTC(2026, 11, 1, 8)],
    ["the evening before spring forward: that midnight is still standard time", Date.UTC(2026, 2, 8, 6), Date.UTC(2026, 2, 8, 8)],
    ["spring forward day before 02:00: the next midnight is daylight time", Date.UTC(2026, 2, 8, 9), Date.UTC(2026, 2, 9, 7)],
    ["spring forward day after 03:00", Date.UTC(2026, 2, 8, 12), Date.UTC(2026, 2, 9, 7)],
    ["the afternoon before fall back: that midnight is still daylight time", Date.UTC(2026, 9, 31, 20), Date.UTC(2026, 10, 1, 7)],
    ["fall back day in the first 01:30: the next midnight is standard time", Date.UTC(2026, 10, 1, 8, 30), Date.UTC(2026, 10, 2, 8)],
    ["fall back day after the change", Date.UTC(2026, 10, 1, 12), Date.UTC(2026, 10, 2, 8)],
  ])("%s", (_name, now, expected) => {
    expect(nextMidnightIn(PACIFIC, now)).toBe(expected);
  });
});

describe("geminiFailure, current snake_case envelope", () => {
  test.each(["safety", "prohibited_content", "blocklist", "image_safety", "content_blocked"])("400 %s is a content block", (code) => {
    expect(geminiFailure(snake(400, code, "Request blocked due to safety violations (harmful content)."), NOW)).toMatchObject({ type: "blocked" });
  });

  test("a content-block code on another status, or another 400 code, is not a content block", () => {
    // synthetic: a content-block code on a 500, and two 400 codes that are not content blocks, to see that only a 400 with a content-block code is blocked.
    expect(geminiFailure(snake(500, "safety"), NOW)).toMatchObject({ type: "failed", transient: true });
    expect(geminiFailure(snake(400, "invalid_request"), NOW)).toMatchObject({ type: "rejected" });
    expect(geminiFailure(snake(400, "failed_precondition"), NOW)).toMatchObject({ type: "rejected" });
  });

  test("rate_limit_exceeded and too_many_requests are throttled, for Retry-After when sent", () => {
    expect(geminiFailure(snake(429, "rate_limit_exceeded"), NOW)).toEqual({ type: "throttled", retryAfterMs: null, detail: expect.any(String) });
    expect(geminiFailure(snake(429, "rate_limit_exceeded", "slow down", { "retry-after": "12" }), NOW)).toMatchObject({
      type: "throttled",
      retryAfterMs: 12_000,
    });
    expect(geminiFailure(snake(429, "too_many_requests"), NOW)).toMatchObject({ type: "throttled", retryAfterMs: null });
  });

  test("quota_exceeded is quota until the next Pacific midnight", () => {
    expect(geminiFailure(snake(429, "quota_exceeded", "You exceeded your daily quota."), NOW)).toMatchObject({
      type: "quota",
      resumeAt: NEXT_PACIFIC_MIDNIGHT,
    });
    // Before the spring-forward change the reset is at 08:00 UTC, after it at 07:00 UTC.
    expect(geminiFailure(snake(429, "quota_exceeded"), Date.UTC(2026, 2, 8, 6))).toMatchObject({ resumeAt: Date.UTC(2026, 2, 8, 8) });
    expect(geminiFailure(snake(429, "quota_exceeded"), Date.UTC(2026, 2, 8, 12))).toMatchObject({ resumeAt: Date.UTC(2026, 2, 9, 7) });
  });

  test("other codes follow the generic HTTP rules", () => {
    expect(geminiFailure(snake(401, "authentication"), NOW)).toMatchObject({ type: "failed", transient: false });
    expect(geminiFailure(snake(402, "payment_required"), NOW)).toMatchObject({ type: "quota" });
    expect(geminiFailure(snake(503, "service_unavailable"), NOW)).toMatchObject({ type: "failed", transient: true });
    expect(geminiFailure(snake(404, "model_not_found"), NOW)).toMatchObject({ type: "rejected" });
  });

  test("the detail carries the status and the message", () => {
    expect(geminiFailure(snake(429, "rate_limit_exceeded", "Rate limit\n exceeded"), NOW)).toMatchObject({ detail: "HTTP 429: Rate limit exceeded" });
  });
});

describe("geminiFailure, legacy numeric envelope", () => {
  test("a per-minute quota id is throttled for RetryInfo.retryDelay, not quota despite the message", () => {
    expect(geminiFailure(legacy("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "29s"), NOW)).toMatchObject({
      type: "throttled",
      retryAfterMs: 29_000,
    });
    expect(geminiFailure(legacy("GenerateRequestsPerMinutePerProjectPerModel-FreeTier", "1.5s"), NOW)).toMatchObject({ retryAfterMs: 1500 });
  });

  test("retryDelay wins over Retry-After; without it Retry-After is used", () => {
    // synthetic: a reply with both a retryDelay and a Retry-After header, and one with only the header, to see which wins.
    const perMinute = "GenerateRequestsPerMinutePerProjectPerModel-FreeTier";
    expect(geminiFailure(legacy(perMinute, "29s", { "retry-after": "90" }), NOW)).toMatchObject({ retryAfterMs: 29_000 });
    expect(geminiFailure(legacy(perMinute, null, { "retry-after": "90" }), NOW)).toMatchObject({ type: "throttled", retryAfterMs: 90_000 });
  });

  test("a per-day quota id is quota until the next Pacific midnight, even with a short retryDelay", () => {
    // synthetic: a per-day quota id with a short retryDelay, to see the quota id win.
    expect(geminiFailure(legacy("GenerateRequestsPerDayPerProjectPerModel-FreeTier", "5s"), NOW)).toMatchObject({
      type: "quota",
      resumeAt: NEXT_PACIFIC_MIDNIGHT,
    });
  });

  test("RESOURCE_EXHAUSTED without quota ids is throttled", () => {
    // synthetic: a 429 without any QuotaFailure detail, with and without a retryDelay.
    expect(geminiFailure(legacy(null, null), NOW)).toMatchObject({ type: "throttled", retryAfterMs: null });
    expect(geminiFailure(legacy(null, "7s"), NOW)).toMatchObject({ type: "throttled", retryAfterMs: 7000 });
  });

  test("a legacy 400 is a client error, and a plain-text 429 follows the generic rules", () => {
    // guessed (not recorded): a legacy 400 INVALID_ARGUMENT envelope, assumed from the same Google error format. synthetic: a plain-text 429 whose body is not JSON.
    const invalid = reply(400, { error: { code: 400, message: "Invalid JSON payload received.", status: "INVALID_ARGUMENT" } });
    expect(geminiFailure(invalid, NOW)).toMatchObject({ type: "rejected" });
    const plain: HttpReply = { status: 429, headers: new Headers({ "retry-after": "90" }), text: "rate limited", json: undefined };
    expect(geminiFailure(plain, NOW)).toMatchObject({ type: "throttled", retryAfterMs: 90_000 });
  });
});
