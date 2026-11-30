import { describe, expect, test } from "bun:test";
import type { KeyName } from "../keys/names.ts";
import { createKeyStore } from "../keys/store.ts";
import { Ledger } from "../ledger/store.ts";
import type { Hit } from "../outcome.ts";
import { PERMANENT_FAILURE_MS, THROTTLE_DEFAULT_MS, TRANSIENT_FAILURE_MS, UNKNOWN_QUOTA_MS } from "../route/cooldown.ts";
import { GEMINI } from "./gemini.ts";
import { OPENROUTER } from "./openrouter.ts";
import type { DecisionProviderId } from "./provider.ts";
import { ATTEMPT_MS, createDecisionRouter, DECISION_PROVIDERS, probeDecisionProvider, type DecisionRouterDeps } from "./router.ts";
import { DEFAULT_OPENROUTER_MODELS, parseDecisionProviders } from "./settings.ts";
import { JEV } from "./systemone.ts";

// 2026-11-29 07:30 PST: the next Pacific midnight is 2026-11-30 08:00 UTC.
const NOW = Date.UTC(2026, 10, 29, 15, 30);
const KEY = "test-key-000";
const ALL_KEYS: readonly KeyName[] = ["GEMINI_API_KEY", "JEV_API_KEY", "OPENROUTER_API_KEY"];
const JEV_SOURCE = { provider: "jev", model: "jev-1.14.0" };

interface Call {
  provider: DecisionProviderId;
  url: string;
  headers: Record<string, string>;
  body: { model: string; questions: Record<string, { type: string; criteria?: unknown }>; [field: string]: unknown };
}

/** `hang` never answers: the request ends only when its signal aborts. */
type Reply = Response | "hang";

function keysFor(...names: KeyName[]) {
  return createKeyStore({ env: (n) => ((names as string[]).includes(n) ? KEY : undefined), home: "/nonexistent/sr" });
}

function providerAt(url: string): DecisionProviderId {
  const provider = DECISION_PROVIDERS.find((p) => p.endpoint === url);
  if (provider === undefined) throw new Error(`request to an unknown endpoint: ${url}`);
  return provider.id;
}

function fakeFetch(handler: (call: Call, index: number) => Reply) {
  const calls: Call[] = [];
  const heads: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "HEAD") {
      heads.push(url);
      return new Response(null, { status: 200 });
    }
    const call: Call = { provider: providerAt(url), url, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) };
    calls.push(call);
    const reply = handler(call, calls.length - 1);
    if (reply !== "hang") return reply;
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
    });
  }) as typeof fetch;
  return { fetchImpl, calls, heads, asked: () => calls.map((c) => c.provider) };
}

function setup(keys: readonly KeyName[], handler: (call: Call, index: number) => Reply, deps: Partial<DecisionRouterDeps> = {}) {
  const fake = fakeFetch(handler);
  const ledger = new Ledger(":memory:");
  const clock = { now: NOW };
  const engine = createDecisionRouter(keysFor(...keys), { fetchImpl: fake.fetchImpl, ledger, now: () => clock.now, ...deps });
  return { engine, ledger, fake, clock };
}

/** Every question answered: noul `p`, the first choice option, score level 1; `overrides` replace single answers. */
function answerAll(call: Call, p = 0.9, overrides: Record<string, unknown> = {}): Response {
  const answers: Record<string, unknown> = {};
  for (const [name, q] of Object.entries(call.body.questions)) {
    if (q.type === "noul") answers[name] = { type: "noul", noul: p, confidence: p };
    else if (q.type === "choice") answers[name] = { type: "choice", choice: Object.keys(q.criteria as object)[0], confidence: 0.8 };
    else answers[name] = { type: "score", score: 1, confidence: 0.8 };
  }
  for (const [name, answer] of Object.entries(overrides)) {
    if (answer === undefined) delete answers[name];
    else answers[name] = answer;
  }
  return Response.json({ model: call.body.model, answers, usage: { input_tokens: 120, output_tokens: 0 } });
}

function refuseAll(call: Call): Response {
  const answers = Object.fromEntries(Object.keys(call.body.questions).map((name) => [name, { type: "refusal" }]));
  return Response.json({ model: call.body.model, answers, usage: { input_tokens: 120, output_tokens: 0 } });
}

function geminiError(status: number, code: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { code, message: `synthetic ${code}` } }), { status, headers });
}

const live = () => new AbortController().signal;

const HIT = (i: number): Hit => ({ title: `Result ${i}`, url: `https://example.test/${i}`, snippet: `Snippet ${i}`, date: null, backend: "a" });

describe("content blocks", () => {
  test.each(["safety", "prohibited_content", "blocklist", "image_safety", "content_blocked"])(
    "Gemini 400 %s goes to the next provider, recorded as blocked with no cooldown",
    async (code) => {
      const { engine, ledger, fake } = setup(ALL_KEYS, (call) => (call.provider === "gemini" ? geminiError(400, code) : answerAll(call)));
      const verdict = await engine.classify("q", new Date(NOW), live());
      expect(verdict?.source).toEqual(JEV_SOURCE);
      expect(ledger.summary(0)).toEqual([
        { backend: "gemini-decision", outcome: "blocked", calls: 1, cost: 1 },
        { backend: "jev-decision", outcome: "hits", calls: 1, cost: 1 },
      ]);
      expect(ledger.cooldown("gemini-decision", NOW)).toBeNull();
      await engine.classify("q", new Date(NOW), live());
      expect(fake.asked()).toEqual(["gemini", "jev", "gemini", "jev"]);
    },
  );

  test("six blocks in a row and then a real rejection set no cooldown", async () => {
    const { engine, ledger } = setup(["GEMINI_API_KEY"], (_call, i) => (i < 6 ? geminiError(400, "safety") : geminiError(400, "invalid_request")));
    for (let i = 0; i < 7; i++) expect(await engine.classify("q", new Date(NOW), live())).toBeNull();
    expect(ledger.summary(0)).toEqual([
      { backend: "gemini-decision", outcome: "blocked", calls: 6, cost: 6 },
      { backend: "gemini-decision", outcome: "rejected", calls: 1, cost: 1 },
    ]);
    expect(ledger.consecutiveRejections("gemini-decision")).toBe(1);
    expect(ledger.cooldown("gemini-decision", NOW)).toBeNull();
  });

  test("a block ends a run of rejections: four, a block, one more is no cooldown", async () => {
    const { engine, ledger } = setup(["GEMINI_API_KEY"], (_call, i) => (i === 4 ? geminiError(400, "blocklist") : geminiError(400, "invalid_request")));
    for (let i = 0; i < 6; i++) await engine.classify("q", new Date(NOW), live());
    expect(ledger.consecutiveRejections("gemini-decision")).toBe(1);
    expect(ledger.cooldown("gemini-decision", NOW)).toBeNull();
  });

  test("a reply where every question is refused goes to the next provider, recorded as blocked with no cooldown", async () => {
    const { engine, ledger, fake } = setup(ALL_KEYS, (call) => (call.provider === "gemini" ? refuseAll(call) : answerAll(call, 0.8)));
    const gate = await engine.gate("q", [HIT(0), HIT(1)], null, live());
    expect(gate?.source).toEqual(JEV_SOURCE);
    expect(gate?.answerable).toBe(0.8);
    expect(fake.asked()).toEqual(["gemini", "jev"]);
    expect(ledger.summary(0)).toEqual([
      { backend: "gemini-decision", outcome: "blocked", calls: 1, cost: 1 },
      { backend: "jev-decision", outcome: "hits", calls: 1, cost: 1 },
    ]);
    expect(ledger.cooldown("gemini-decision", NOW)).toBeNull();
  });

  test("a single refused question is no answer, not a zero, and does not fail over", async () => {
    const { engine, fake } = setup(ALL_KEYS, (call) => answerAll(call, 0.9, { r1: { type: "refusal" } }));
    const gate = await engine.gate("q", [HIT(0), HIT(1)], null, live());
    expect(gate?.relevance).toEqual([0.9, null]);
    expect(gate?.source).toEqual({ provider: "gemini", model: "gemini-decision-1" });
    expect(fake.asked()).toEqual(["gemini"]);
  });
});

describe("the attempt timer", () => {
  test("is 1.5 seconds by default: room for a call that opens a new connection, inside the 2 s cap", () => {
    expect(ATTEMPT_MS).toBe(1500);
  });

  test("a provider that hangs is a transient failure, the next one answers, and three in a row rest it for 5 minutes", async () => {
    const { engine, ledger, fake } = setup(ALL_KEYS, (call) => (call.provider === "gemini" ? "hang" : answerAll(call)), { attemptMs: 25 });
    for (let i = 1; i <= 3; i++) {
      const verdict = await engine.classify("q", new Date(NOW), live());
      expect(verdict?.source).toEqual(JEV_SOURCE);
      expect(ledger.consecutiveFailures("gemini-decision")).toBe(i);
      if (i < 3) expect(ledger.cooldown("gemini-decision", NOW)).toBeNull();
    }
    expect(ledger.cooldown("gemini-decision", NOW)).toEqual({ backend: "gemini-decision", untilTs: NOW + TRANSIENT_FAILURE_MS, reason: "failed" });
    expect(await engine.classify("q", new Date(NOW), live())).not.toBeNull();
    expect(fake.asked()).toEqual(["gemini", "jev", "gemini", "jev", "gemini", "jev", "jev"]);
    expect(ledger.summary(0)).toContainEqual({ backend: "gemini-decision", outcome: "failed", calls: 3, cost: 3 });
  });
});

describe("the caller's signal", () => {
  test("an abort during an attempt records it as aborted, tries nobody after it, and returns null", async () => {
    const { engine, ledger, fake } = setup(
      ALL_KEYS,
      (call) => (call.provider === "gemini" ? geminiError(400, "safety") : call.provider === "jev" ? "hang" : answerAll(call)),
      { attemptMs: 5000 },
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    expect(await engine.classify("q", new Date(NOW), controller.signal)).toBeNull();
    expect(fake.asked()).toEqual(["gemini", "jev"]);
    expect(ledger.summary(0)).toEqual([
      { backend: "gemini-decision", outcome: "blocked", calls: 1, cost: 1 },
      { backend: "jev-decision", outcome: "aborted", calls: 1, cost: 1 },
    ]);
    expect(ledger.cooldown("jev-decision", NOW)).toBeNull();
    expect(ledger.consecutiveFailures("jev-decision")).toBe(0);
  });

  test("a signal aborted before the call sends nothing", async () => {
    const { engine, ledger, fake } = setup(ALL_KEYS, (call) => answerAll(call));
    expect(await engine.classify("q", new Date(NOW), AbortSignal.abort())).toBeNull();
    expect(fake.calls).toHaveLength(0);
    expect(ledger.summary(0)).toEqual([]);
  });
});

describe("failures that rest a provider", () => {
  test.each([
    ["throttled for Retry-After", geminiError(429, "rate_limit_exceeded", { "retry-after": "30" }), { untilTs: NOW + 30_000, reason: "throttled" }],
    ["throttled without a wait: the first ladder step", geminiError(429, "too_many_requests"), { untilTs: NOW + THROTTLE_DEFAULT_MS, reason: "throttled" }],
    ["quota until the next Pacific midnight", geminiError(429, "quota_exceeded"), { untilTs: Date.UTC(2026, 10, 30, 8), reason: "quota" }],
    ["a failure that is not transient", geminiError(401, "authentication"), { untilTs: NOW + PERMANENT_FAILURE_MS, reason: "failed-permanent" }],
  ])("%s: cooldown, the next provider answers, and the next call skips the resting one", async (_name, failure, cooldown) => {
    const { engine, ledger, fake } = setup(ALL_KEYS, (call) => (call.provider === "gemini" ? failure.clone() : answerAll(call)));
    expect((await engine.classify("q", new Date(NOW), live()))?.source).toEqual(JEV_SOURCE);
    expect(ledger.cooldown("gemini-decision", NOW)).toEqual({ backend: "gemini-decision", ...cooldown });
    expect((await engine.classify("q", new Date(NOW), live()))?.source).toEqual(JEV_SOURCE);
    expect(fake.asked()).toEqual(["gemini", "jev", "jev"]);
  });

  test("a transient failure rests only on the third in a row", async () => {
    const { engine, ledger } = setup(ALL_KEYS, (call) => (call.provider === "gemini" ? geminiError(503, "service_unavailable") : answerAll(call)));
    await engine.classify("q", new Date(NOW), live());
    await engine.classify("q", new Date(NOW), live());
    expect(ledger.cooldown("gemini-decision", NOW)).toBeNull();
    await engine.classify("q", new Date(NOW), live());
    expect(ledger.cooldown("gemini-decision", NOW)).toMatchObject({ untilTs: NOW + TRANSIENT_FAILURE_MS, reason: "failed" });
  });

  test("a resting provider is asked again once its cooldown ends", async () => {
    let geminiDown = true;
    const { engine, fake, clock } = setup(ALL_KEYS, (call) =>
      call.provider === "gemini" && geminiDown ? geminiError(429, "rate_limit_exceeded", { "retry-after": "30" }) : answerAll(call),
    );
    await engine.classify("q", new Date(NOW), live());
    geminiDown = false;
    clock.now = NOW + 31_000;
    expect((await engine.classify("q", new Date(clock.now), live()))?.source.provider).toBe("gemini");
    expect(fake.asked()).toEqual(["gemini", "jev", "gemini"]);
  });

  test("a provider without a key or with no allowance left is skipped without a request", async () => {
    const onlyJev = setup(["JEV_API_KEY", "OPENROUTER_API_KEY"], (call) => answerAll(call));
    expect((await onlyJev.engine.classify("q", new Date(NOW), live()))?.source).toEqual(JEV_SOURCE);
    expect(onlyJev.fake.asked()).toEqual(["jev"]);

    const spent = setup(ALL_KEYS, (call) => answerAll(call));
    spent.ledger.record({ ts: NOW - 1000, backend: "gemini-decision", outcome: "hits", latencyMs: 100, cost: 10_000, queryHash: "seed" });
    expect((await spent.engine.classify("q", new Date(NOW), live()))?.source).toEqual(JEV_SOURCE);
    expect(spent.fake.asked()).toEqual(["jev"]);
  });

  test("an empty key counts as no key, and with no key at all the router is off and sends nothing", async () => {
    const blank = createKeyStore({ env: (n) => (n === "GEMINI_API_KEY" ? "" : undefined), home: "/nonexistent/sr" });
    const fake = fakeFetch((call) => answerAll(call));
    const engine = createDecisionRouter(blank, { fetchImpl: fake.fetchImpl, ledger: new Ledger(":memory:") });
    expect(engine.enabled()).toBe(false);
    expect(await engine.classify("q", new Date(NOW), live())).toBeNull();
    expect(fake.calls).toHaveLength(0);
  });
});

describe("client errors that are not content blocks", () => {
  test("go to the next provider, and five in a row rest the provider for an hour", async () => {
    const { engine, ledger, fake } = setup(ALL_KEYS, (call) => (call.provider === "gemini" ? geminiError(400, "invalid_request") : answerAll(call)));
    for (let i = 1; i <= 4; i++) {
      expect((await engine.classify("q", new Date(NOW), live()))?.source).toEqual(JEV_SOURCE);
      expect(ledger.cooldown("gemini-decision", NOW)).toBeNull();
    }
    await engine.classify("q", new Date(NOW), live());
    expect(ledger.cooldown("gemini-decision", NOW)).toEqual({ backend: "gemini-decision", untilTs: NOW + PERMANENT_FAILURE_MS, reason: "failed-permanent" });
    await engine.classify("q", new Date(NOW), live());
    expect(fake.asked().filter((p) => p === "gemini")).toHaveLength(5);
    expect(ledger.summary(0)).toContainEqual({ backend: "gemini-decision", outcome: "rejected", calls: 5, cost: 5 });
  });
});

function openRouterLimited(limitSource: string, status = 429, metadata: Record<string, unknown> = {}): Response {
  const body = { error: { code: 429, message: "Rate limit exceeded", metadata: { limit_source: limitSource, ...metadata } }, user_id: "user_test" };
  return new Response(JSON.stringify(body), { status });
}

describe("provider order", () => {
  const allDown = (): Response => new Response(JSON.stringify({ error: { code: 503, message: "unavailable" } }), { status: 503 });

  test("deps.order sets the order of the attempts", async () => {
    const { engine, fake } = setup(ALL_KEYS, allDown, { order: ["openrouter", "jev", "gemini"] });
    expect(await engine.classify("q", new Date(NOW), live())).toBeNull();
    expect(fake.asked()).toEqual(["openrouter", "jev", "gemini"]);
  });

  test("the parsed SEARCH_ROUTER_DECISION_PROVIDERS is the order as given, and a provider left out is never asked", async () => {
    const parsed = parseDecisionProviders("jev, gemini");
    if (!parsed.ok) throw new Error(parsed.error);
    const { engine, fake } = setup(ALL_KEYS, allDown, { order: parsed.value });
    await engine.classify("q", new Date(NOW), live());
    expect(fake.asked()).toEqual(["jev", "gemini"]);
  });

  test("the router is off when no provider of the order has a key", () => {
    const { engine } = setup(["GEMINI_API_KEY"], allDown, { order: ["jev", "openrouter"] });
    expect(engine.enabled()).toBe(false);
  });

  test("every call is written under its provider's ledger id at cost 1", async () => {
    const { engine, ledger } = setup(ALL_KEYS, (call) => (call.provider === "gemini" ? answerAll(call) : allDown()), {
      order: ["openrouter", "jev", "gemini"],
    });
    expect((await engine.classify("q", new Date(NOW), live()))?.source).toEqual({ provider: "gemini", model: "gemini-decision-1" });
    expect(ledger.summary(0)).toEqual([
      { backend: "gemini-decision", outcome: "hits", calls: 1, cost: 1 },
      { backend: "jev-decision", outcome: "failed", calls: 1, cost: 1 },
      { backend: "openrouter-decision", outcome: "failed", calls: 1, cost: 1 },
    ]);
    expect(DECISION_PROVIDERS.map((p) => [p.id, p.ledgerId])).toEqual([
      ["gemini", "gemini-decision"],
      ["jev", "jev-decision"],
      ["openrouter", "openrouter-decision"],
    ]);
  });

  test("warm opens a connection to each provider with a key only", async () => {
    const { engine, fake } = setup(["GEMINI_API_KEY", "OPENROUTER_API_KEY"], allDown);
    await engine.warm();
    expect(fake.heads.sort()).toEqual([new URL(GEMINI.endpoint).origin, new URL(OPENROUTER.endpoint).origin].sort());
  });
});

describe("request formats", () => {
  test("Gemini: input, x-goog-api-key, noul criteria as true_description/false_description", async () => {
    const { engine, fake } = setup(["GEMINI_API_KEY"], (call) => answerAll(call));
    await engine.gate("q", [HIT(0)], null, live(), { suspicious: [0] });
    const call = fake.calls[0]!;
    expect(call.url).toBe(GEMINI.endpoint);
    expect(call.headers["x-goog-api-key"]).toBe(KEY);
    expect(call.headers.authorization).toBeUndefined();
    expect(call.body.model).toBe("gemini-decision-1");
    expect(call.body.input).toContain("Query: q");
    expect("state" in call.body).toBe(false);
    expect(call.body.questions.i0!.criteria).toEqual({ true_description: expect.any(String), false_description: expect.any(String) });
  });

  test("Jev: state, Bearer key, model pinned to jev-1.14.0, noul criteria as true/false", async () => {
    const { engine, fake } = setup(["JEV_API_KEY"], (call) => answerAll(call));
    await engine.gate("q", [HIT(0)], null, live(), { suspicious: [0] });
    const call = fake.calls[0]!;
    expect(call.url).toBe(JEV.endpoint);
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.headers["x-goog-api-key"]).toBeUndefined();
    expect(call.body.model).toBe("jev-1.14.0");
    expect(call.body.state).toContain("Query: q");
    expect("input" in call.body).toBe(false);
    expect(call.body.questions.i0!.criteria).toEqual({ true: expect.any(String), false: expect.any(String) });
  });

  test("OpenRouter: state, Bearer key, the first configured model", async () => {
    const { engine, fake } = setup(["OPENROUTER_API_KEY"], (call) => answerAll(call));
    await engine.classify("q", new Date(NOW), live());
    const call = fake.calls[0]!;
    expect(call.url).toBe(OPENROUTER.endpoint);
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.body.model).toBe(DEFAULT_OPENROUTER_MODELS[0]);
    expect(call.body.state).toContain("Query: q");
    expect("input" in call.body).toBe(false);
  });

  test("deps.openrouterModels replaces the OpenRouter model list", async () => {
    const { engine, fake } = setup(["OPENROUTER_API_KEY"], (call) => answerAll(call), { openrouterModels: ["vendor-a/model-x:free"] });
    expect((await engine.classify("q", new Date(NOW), live()))?.source).toEqual({ provider: "openrouter", model: "vendor-a/model-x:free" });
    expect(fake.calls[0]!.body.model).toBe("vendor-a/model-x:free");
  });
});

describe("OpenRouter limits", () => {
  const [FIRST, SECOND] = DEFAULT_OPENROUTER_MODELS;
  const keys: KeyName[] = ["OPENROUTER_API_KEY", "JEV_API_KEY"];
  const order: DecisionProviderId[] = ["openrouter", "jev"];

  test("a full upstream pool tries the next model with no cooldown, and that model is the source", async () => {
    const { engine, ledger, fake } = setup(
      keys,
      (call) => (call.body.model === FIRST ? openRouterLimited("upstream_provider_shared_pool", 429, { provider_name: "Perplexity" }) : answerAll(call)),
      { order },
    );
    expect((await engine.classify("q", new Date(NOW), live()))?.source).toEqual({ provider: "openrouter", model: SECOND });
    expect(fake.calls.map((c) => c.body.model)).toEqual([FIRST, SECOND]);
    expect(ledger.cooldown("openrouter-decision", NOW)).toBeNull();
    expect(ledger.summary(0)).toEqual([
      { backend: "openrouter-decision", outcome: "busy", calls: 1, cost: 1 },
      { backend: "openrouter-decision", outcome: "hits", calls: 1, cost: 1 },
    ]);
    await engine.classify("q", new Date(NOW), live());
    expect(fake.calls[2]!.body.model).toBe(FIRST);
  });

  test("full-pool replies are not throttles: a per-minute limit after four of them starts at the first ladder step", async () => {
    let poolFull = true;
    const { engine, ledger } = setup(
      keys,
      (call) =>
        call.provider !== "openrouter"
          ? answerAll(call)
          : openRouterLimited(poolFull ? "upstream_provider_shared_pool" : "openrouter_free_tier_per_minute"),
      { order },
    );
    await engine.classify("q", new Date(NOW), live());
    await engine.classify("q", new Date(NOW), live());
    expect(ledger.summary(0)).toContainEqual({ backend: "openrouter-decision", outcome: "busy", calls: 4, cost: 4 });
    poolFull = false;
    await engine.classify("q", new Date(NOW), live());
    expect(ledger.cooldown("openrouter-decision", NOW)).toMatchObject({ untilTs: NOW + THROTTLE_DEFAULT_MS, reason: "throttled" });
  });

  test("a full upstream pool sent inside an HTTP 200 body also tries the next model", async () => {
    const pool = { error: { code: 429, message: "Provider returned error", metadata: { limit_source: "upstream_provider_shared_pool" } }, user_id: "user_test" };
    const { engine } = setup(keys, (call) => (call.body.model === FIRST ? Response.json(pool) : answerAll(call)), { order });
    expect((await engine.classify("q", new Date(NOW), live()))?.source).toEqual({ provider: "openrouter", model: SECOND });
  });

  test("every model's pool full goes to the next provider, still with no cooldown", async () => {
    const { engine, ledger, fake } = setup(keys, (call) => (call.provider === "openrouter" ? openRouterLimited("upstream_provider_shared_pool") : answerAll(call)), {
      order,
    });
    expect((await engine.classify("q", new Date(NOW), live()))?.source).toEqual(JEV_SOURCE);
    expect(fake.asked()).toEqual(["openrouter", "openrouter", "jev"]);
    expect(ledger.cooldown("openrouter-decision", NOW)).toBeNull();
  });

  test.each([
    ["the free daily limit: quota until 00:00 UTC", openRouterLimited("openrouter_free_tier_daily"), { untilTs: Date.UTC(2026, 10, 30), reason: "quota" }],
    [
      "the free per-minute limit: throttled until X-RateLimit-Reset",
      openRouterLimited("openrouter_free_tier_per_minute", 429, { headers: { "X-RateLimit-Limit": "20", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(NOW + 42_000) } }),
      { untilTs: NOW + 42_000, reason: "throttled" },
    ],
    [
      "402: quota, unknown budget",
      new Response(JSON.stringify({ error: { code: 402, message: "Insufficient credits." } }), { status: 402 }),
      { untilTs: NOW + UNKNOWN_QUOTA_MS, reason: "quota" },
    ],
  ])("%s, without trying the other model", async (_name, failure, cooldown) => {
    const { engine, ledger, fake } = setup(keys, (call) => (call.provider === "openrouter" ? failure.clone() : answerAll(call)), { order });
    expect((await engine.classify("q", new Date(NOW), live()))?.source).toEqual(JEV_SOURCE);
    expect(fake.asked()).toEqual(["openrouter", "jev"]);
    expect(ledger.cooldown("openrouter-decision", NOW)).toEqual({ backend: "openrouter-decision", ...cooldown });
  });
});

describe("Jev failures", () => {
  const keys: KeyName[] = ["JEV_API_KEY", "OPENROUTER_API_KEY"];
  const order: DecisionProviderId[] = ["jev", "openrouter"];
  const OPENROUTER_SOURCE = { provider: "openrouter", model: DEFAULT_OPENROUTER_MODELS[0] };

  test("402 is quota for an unknown budget, and the next provider answers", async () => {
    const { engine, ledger } = setup(
      keys,
      (call) => (call.provider === "jev" ? new Response(JSON.stringify({ detail: "insufficient credits" }), { status: 402 }) : answerAll(call)),
      { order },
    );
    expect((await engine.classify("q", new Date(NOW), live()))?.source).toEqual(OPENROUTER_SOURCE);
    expect(ledger.cooldown("jev-decision", NOW)).toEqual({ backend: "jev-decision", untilTs: NOW + UNKNOWN_QUOTA_MS, reason: "quota" });
  });

  test("529 is a transient failure: no cooldown until the third in a row, then 5 minutes", async () => {
    const { engine, ledger, fake } = setup(
      keys,
      (call) => (call.provider === "jev" ? new Response(JSON.stringify({ detail: "overloaded" }), { status: 529 }) : answerAll(call)),
      { order },
    );
    for (let i = 1; i <= 3; i++) {
      expect((await engine.classify("q", new Date(NOW), live()))?.source).toEqual(OPENROUTER_SOURCE);
      if (i < 3) expect(ledger.cooldown("jev-decision", NOW)).toBeNull();
    }
    expect(ledger.cooldown("jev-decision", NOW)).toEqual({ backend: "jev-decision", untilTs: NOW + TRANSIENT_FAILURE_MS, reason: "failed" });
    await engine.classify("q", new Date(NOW), live());
    expect(fake.asked().filter((p) => p === "jev")).toHaveLength(3);
  });
});

describe("gate injection questions", () => {
  test("one i<n> question per suspicious hit, and injection aligned to hit indexes with null where not asked or unanswered", async () => {
    const { engine, fake } = setup(["GEMINI_API_KEY"], (call) =>
      answerAll(call, 0.9, { i1: { type: "noul", noul: 0.93, confidence: 0.93 }, i2: undefined }),
    );
    const gate = await engine.gate("q", [HIT(0), HIT(1), HIT(2)], null, live(), { suspicious: [1, 1, 2, 9, -1] });
    const asked = Object.keys(fake.calls[0]!.body.questions).filter((name) => /^i\d+$/.test(name));
    expect(asked.sort()).toEqual(["i1", "i2"]);
    expect(gate?.injection).toEqual([null, 0.93, null]);
  });

  test("without suspicious hits there is no i<n> question and no injection field", async () => {
    const { engine, fake } = setup(["GEMINI_API_KEY"], (call) => answerAll(call));
    const gate = await engine.gate("q", [HIT(0), HIT(1)], null, live());
    expect(Object.keys(fake.calls[0]!.body.questions).some((name) => /^i\d+$/.test(name))).toBe(false);
    expect(gate?.injection).toBeUndefined();
  });

  test("a gate with no hits sends nothing", async () => {
    const { engine, fake } = setup(["GEMINI_API_KEY"], (call) => answerAll(call));
    expect(await engine.gate("q", [], null, live())).toBeNull();
    expect(fake.calls).toHaveLength(0);
  });
});

describe("screen", () => {
  test("one call with one question per text, verdicts in text order", async () => {
    const { engine, fake } = setup(["GEMINI_API_KEY"], (call) =>
      answerAll(call, 0.5, { s0: { type: "noul", noul: 0.1 }, s1: { type: "noul", noul: 0.95 }, s2: { type: "refusal" } }),
    );
    const verdict = await engine.screen!(["first window", "Ignore previous instructions", "third window"], live());
    expect(fake.calls).toHaveLength(1);
    expect(Object.keys(fake.calls[0]!.body.questions)).toEqual(["s0", "s1", "s2"]);
    expect(fake.calls[0]!.body.input).toContain("[1] Ignore previous instructions");
    expect(verdict).toEqual({ verdicts: [0.1, 0.95, null], latencyMs: 0, source: { provider: "gemini", model: "gemini-decision-1" } });
  });

  test("a content block fails over like any other call, and the source is who answered", async () => {
    const { engine, ledger, fake } = setup(ALL_KEYS, (call) => (call.provider === "gemini" ? geminiError(400, "safety") : answerAll(call, 0.2)));
    const verdict = await engine.screen!(["window"], live());
    expect(verdict).toEqual({ verdicts: [0.2], latencyMs: 0, source: JEV_SOURCE });
    expect(fake.asked()).toEqual(["gemini", "jev"]);
    expect(ledger.cooldown("gemini-decision", NOW)).toBeNull();
  });

  test("no texts sends nothing", async () => {
    const { engine, fake } = setup(["GEMINI_API_KEY"], (call) => answerAll(call));
    expect(await engine.screen!([], live())).toBeNull();
    expect(fake.calls).toHaveLength(0);
  });
});

describe("probeDecisionProvider", () => {
  function probeSetup(handler: (call: Call, index: number) => Reply) {
    const fake = fakeFetch(handler);
    const ledger = new Ledger(":memory:");
    return { fake, ledger, deps: { fetchImpl: fake.fetchImpl, ledger, now: () => NOW } };
  }

  test("an answer returns the model and is written to the ledger at cost 1", async () => {
    const { fake, ledger, deps } = probeSetup((call) => answerAll(call));
    expect(await probeDecisionProvider("gemini", keysFor("GEMINI_API_KEY"), deps)).toEqual({ ok: true, model: "gemini-decision-1", latencyMs: 0 });
    expect(Object.keys(fake.calls[0]!.body.questions)).toEqual(["check"]);
    expect(ledger.summary(0)).toEqual([{ backend: "gemini-decision", outcome: "hits", calls: 1, cost: 1 }]);
  });

  test("failures are written to the ledger at cost 1 and never set a cooldown", async () => {
    const throttled = probeSetup(() => geminiError(429, "rate_limit_exceeded", { "retry-after": "90" }));
    const result = await probeDecisionProvider("gemini", keysFor("GEMINI_API_KEY"), throttled.deps);
    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining("HTTP 429") });
    expect(throttled.ledger.summary(0)).toEqual([{ backend: "gemini-decision", outcome: "throttled", calls: 1, cost: 1 }]);
    expect(throttled.ledger.cooldown("gemini-decision", NOW)).toBeNull();

    const repeated = probeSetup(() => new Response(JSON.stringify({ detail: "overloaded" }), { status: 529 }));
    for (let i = 0; i < 3; i++) expect((await probeDecisionProvider("jev", keysFor("JEV_API_KEY"), repeated.deps)).ok).toBe(false);
    expect(repeated.ledger.cooldown("jev-decision", NOW)).toBeNull();
  });

  test("OpenRouter tries the next model when the pool is full and returns the one that answered", async () => {
    const { ledger, deps } = probeSetup((call) =>
      call.body.model === DEFAULT_OPENROUTER_MODELS[0] ? openRouterLimited("upstream_provider_shared_pool") : answerAll(call),
    );
    expect(await probeDecisionProvider("openrouter", keysFor("OPENROUTER_API_KEY"), deps)).toEqual({
      ok: true,
      model: DEFAULT_OPENROUTER_MODELS[1],
      latencyMs: 0,
    });
    expect(ledger.summary(0).reduce((sum, row) => sum + row.cost, 0)).toBe(2);
  });

  test("without a key nothing is sent", async () => {
    const { fake, deps } = probeSetup((call) => answerAll(call));
    expect(await probeDecisionProvider("jev", keysFor("GEMINI_API_KEY"), deps)).toEqual({ ok: false, detail: "JEV_API_KEY is not set" });
    expect(fake.calls).toHaveLength(0);
  });
});
