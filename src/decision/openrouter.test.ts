import { describe, expect, test } from "bun:test";
import { loadFixture, replay } from "../backends/fixtures/fixture.ts";
import { createKeyStore } from "../keys/store.ts";
import { normalizeAnswers } from "./answers.ts";
import { OPENROUTER, openRouterFailure } from "./openrouter.ts";
import type { Question } from "./questions.ts";
import { probeDecisionProvider } from "./router.ts";
import type { HttpReply } from "./transport.ts";

const NOW = Date.UTC(2026, 10, 29, 15, 30);
const probe = loadFixture(import.meta.dir, "openrouter-decision", "probe");

const reply = (status: number, json: unknown, headers: Record<string, string> = {}): HttpReply => ({
  status,
  headers: new Headers(headers),
  text: JSON.stringify(json),
  json,
});

// guessed (not recorded): the 429 body with `error.metadata.limit_source`, as described in https://openrouter.ai/docs/limits; a spent allowance is not provoked on purpose.
const limited = (limitSource: string, extra: Record<string, unknown> = {}) =>
  reply(429, { error: { code: 429, message: "Rate limit exceeded", metadata: { limit_source: limitSource, ...extra } }, user_id: "user_test" });

describe("the OpenRouter key probe against a recorded answer", () => {
  test("one noul question is posted to the first model with a bearer key and the reply counts as an answer", async () => {
    const { fetchImpl, calls } = replay(probe);
    const keys = createKeyStore({ env: (n) => (n === "OPENROUTER_API_KEY" ? "test-openrouter-key" : undefined), home: "/nonexistent/sr" });
    expect(await probeDecisionProvider("openrouter", keys, { fetchImpl })).toEqual({
      ok: true,
      model: "perplexity/pplx-decider-v1.3:free",
      latencyMs: expect.any(Number),
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://openrouter.ai/api/alpha/decisions", method: "POST" });
    expect(calls[0]!.headers.authorization).toBe("Bearer test-openrouter-key");
    expect(calls[0]!.headers["x-goog-api-key"]).toBeUndefined();
    expect(calls[0]!.body).toEqual({
      model: "perplexity/pplx-decider-v1.3:free",
      state: "Water boils at 100 degrees Celsius at sea level.",
      questions: { check: { type: "noul", instructions: "Does the text state a boiling point for water?" } },
    });
    expect(calls[0]!.body).toEqual(probe.exchanges[0]!.request.body);
  });

  test("the recorded answer, with its resolved model, usage and provider fields, reads as one noul probability", () => {
    const questions = (probe.exchanges[0]!.request.body as { questions: Record<string, Question> }).questions;
    const recorded = (probe.exchanges[0]!.response.body as { json: unknown }).json;
    expect(normalizeAnswers(questions, recorded)).toEqual({ answers: { check: { type: "noul", p: 0.9984940779615686 } }, refused: 0 });
  });
});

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

  // guessed (not recorded): the 402 bodies of https://openrouter.ai/docs/limits.
  test("402 is quota, for Retry-After when the in-flight budget names one", () => {
    expect(openRouterFailure(reply(402, { error: { code: 402, message: "Insufficient credits." } }), NOW)).toMatchObject({ type: "quota", resumeAt: null });
    const inFlight = reply(402, { error: { code: 402, message: "budget", metadata: { limit_source: "openrouter_in_flight_budget" } } }, { "retry-after": "5" });
    expect(openRouterFailure(inFlight, NOW)).toMatchObject({ type: "quota", resumeAt: NOW + 5000 });
  });

  // guessed (not recorded): 401, 503 and 400 bodies in the `{ error: { code, message } }` envelope the 429 and 402 samples use; none of these statuses has been provoked.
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
