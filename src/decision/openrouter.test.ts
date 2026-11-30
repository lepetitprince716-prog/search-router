import { describe, expect, test } from "bun:test";
import { OPENROUTER, openRouterFailure } from "./openrouter.ts";
import type { HttpReply } from "./transport.ts";

const NOW = Date.UTC(2026, 10, 29, 15, 30);

const reply = (status: number, json: unknown, headers: Record<string, string> = {}): HttpReply => ({
  status,
  headers: new Headers(headers),
  text: JSON.stringify(json),
  json,
});

const limited = (limitSource: string, extra: Record<string, unknown> = {}) =>
  reply(429, { error: { code: 429, message: "Rate limit exceeded", metadata: { limit_source: limitSource, ...extra } }, user_id: "user_test" });

describe("OpenRouter errors", () => {
  test("the free daily limit is quota until 00:00 UTC", () => {
    expect(openRouterFailure(limited("openrouter_free_tier_daily"), NOW)).toMatchObject({ type: "quota", resumeAt: Date.UTC(2026, 10, 30) });
  });

  test("the free per-minute limit is throttled until X-RateLimit-Reset, else without a wait", () => {
    const withReset = limited("openrouter_free_tier_per_minute", {
      headers: { "X-RateLimit-Limit": "20", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(NOW + 42_000) },
    });
    expect(openRouterFailure(withReset, NOW)).toMatchObject({ type: "throttled", retryAfterMs: 42_000 });
    expect(openRouterFailure(limited("openrouter_free_tier_per_minute"), NOW)).toMatchObject({ type: "throttled", retryAfterMs: null });
  });

  test("a full upstream pool moves to the next model", () => {
    expect(openRouterFailure(limited("upstream_provider_shared_pool", { provider_name: "Perplexity" }), NOW)).toMatchObject({ type: "next-model" });
  });

  test("402 is quota, for Retry-After when the in-flight budget names one", () => {
    expect(openRouterFailure(reply(402, { error: { code: 402, message: "Insufficient credits." } }), NOW)).toMatchObject({ type: "quota", resumeAt: null });
    const inFlight = reply(402, { error: { code: 402, message: "budget", metadata: { limit_source: "openrouter_in_flight_budget" } } }, { "retry-after": "5" });
    expect(openRouterFailure(inFlight, NOW)).toMatchObject({ type: "quota", resumeAt: NOW + 5000 });
  });

  test("other statuses follow the generic HTTP rules", () => {
    expect(openRouterFailure(reply(401, { error: { code: 401, message: "No auth credentials found" } }), NOW)).toMatchObject({ type: "failed", transient: false });
    expect(openRouterFailure(reply(503, { error: { code: 503, message: "unavailable" } }), NOW)).toMatchObject({ type: "failed", transient: true });
    expect(openRouterFailure(reply(400, { error: { code: 400, message: "bad questions" } }), NOW)).toMatchObject({ type: "rejected" });
  });

  test("provider facts: endpoint, ledger id, default models", () => {
    expect(OPENROUTER.endpoint).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(OPENROUTER.ledgerId).toBe("openrouter-decision");
    expect(OPENROUTER.models).toEqual(["perplexity/pplx-decider-v1.3:free", "perplexity/pplx-decider-flash-v1.3:free"]);
  });
});
