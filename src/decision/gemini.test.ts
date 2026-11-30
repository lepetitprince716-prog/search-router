import { describe, expect, test } from "bun:test";
import { createKeyStore } from "../keys/store.ts";
import { Ledger } from "../ledger/store.ts";
import type { Hit, SearchRequest } from "../outcome.ts";
import { applyGateToHits } from "./engine.ts";
import { GEMINI } from "./gemini.ts";
import { createDecisionRouter } from "./router.ts";

const REQ: SearchRequest = {
  query: "latest gemini decision api pricing",
  need: "quick",
  after: null,
  site: null,
  newName: null,
  maxResults: 5,
};

const HIT = (i: number, backend = "a"): Hit => ({
  title: `Result ${i}`,
  url: `https://example.test/${i}`,
  snippet: `Snippet ${i}`,
  date: "2026-11-20",
  backend,
});
describe("createDecisionRouter with only a Gemini key", () => {
  test("sends valid /v1beta/decisions payload with x-goog-api-key and parses classify + gate", async () => {
    const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "HEAD") return new Response(null, { status: 200 });
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url, headers, body });
      const qs = body.questions as Record<string, unknown>;
      if ("kind" in qs) {
        return new Response(
          JSON.stringify({
            answers: {
              kind: { type: "choice", choice: "entity", confidence: 0.88, probabilities: { entity: 0.88, other: 0.12 } },
              recency: { type: "score", score: 3.2, confidence: 0.8 },
              exact: { type: "noul", noul: 0.2, confidence: 0.8 },
              zh_sources: { type: "noul", noul: 0.05, confidence: 0.95 },
            },
            usage: { total_input_tokens: 420, total_output_tokens: 0 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          answers: {
            r0: { type: "noul", noul: 0.91, confidence: 0.91 },
            r1: { type: "noul", noul: 0.15, confidence: 0.85 },
            answerable: { type: "noul", noul: 0.89, confidence: 0.89 },
            conflict: { type: "noul", noul: 0.1, confidence: 0.9 },
            same_name: { type: "noul", noul: 0.95, confidence: 0.95 },
          },
          usage: { total_input_tokens: 510, total_output_tokens: 0 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const keys = createKeyStore({ env: (n) => (n === "GEMINI_API_KEY" ? "test-gemini-key" : undefined), home: "/nonexistent/sr" });
    const engine = createDecisionRouter(keys, { fetchImpl });
    expect(engine.enabled()).toBe(true);
    await engine.warm();

    const pre = await engine.classify(REQ.query, new Date("2026-11-24T00:00:00Z"), new AbortController().signal);
    expect(pre?.kind).toBe("entity");
    expect(pre?.kindConfidence).toBeCloseTo(0.88, 3);

    const gate = await engine.gate(REQ.query, [HIT(0), HIT(1)], "Gemini Decision 1", new AbortController().signal);
    expect(gate?.relevance).toEqual([0.91, 0.15]);
    expect(gate?.answerable).toBeCloseTo(0.89, 3);
    expect(gate?.sameName).toBeCloseTo(0.95, 3);

    expect(seen).toHaveLength(2);
    expect(seen[0]!.url).toBe(GEMINI.endpoint);
    expect(seen[0]!.headers["x-goog-api-key"]).toBe("test-gemini-key");
    expect(seen[0]!.body.model).toBe(GEMINI.models[0]);
  });

  test("degrades cleanly to null on HTTP 400 safety block or network failure", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { code: "safety", message: "blocked" } }), { status: 400 })) as unknown as typeof fetch;
    const keys = createKeyStore({ env: (n) => (n === "GEMINI_API_KEY" ? "test-gemini-key" : undefined), home: "/nonexistent/sr" });
    const engine = createDecisionRouter(keys, { fetchImpl });
    expect(await engine.classify("q", new Date(), new AbortController().signal)).toBeNull();
    expect(await engine.gate("q", [HIT(0)], null, new AbortController().signal)).toBeNull();
  });

  test("rejects out-of-range noul scores and leaves missing hit scores null", async () => {
    const fetchImpl = (async () =>
      Response.json({ answers: { answerable: { noul: 0.92 }, r0: { noul: 7 }, r1: { noul: -0.2 } } })) as unknown as typeof fetch;
    const keys = createKeyStore({ env: (n) => (n === "GEMINI_API_KEY" ? "test-gemini-key" : undefined), home: "/nonexistent/sr" });
    const engine = createDecisionRouter(keys, { fetchImpl });
    const g = await engine.gate("q", [HIT(0), HIT(1), HIT(2)], null, new AbortController().signal);
    expect(g?.relevance).toEqual([null, null, null]);
    const applied = applyGateToHits([HIT(0), HIT(1), HIT(2)], g!, 3);
    expect(applied.hits.every((h) => h.relevance === undefined)).toBe(true);
  });

  test("HTTP 429 puts the decision engine into cooldown and records it in the ledger", async () => {
    let posts = 0;
    let now = 1_000_000;
    const ledger = new Ledger(":memory:");
    const fetchImpl = (async () => {
      posts++;
      return new Response("rate limited", { status: 429, headers: { "retry-after": "90" } });
    }) as unknown as typeof fetch;
    const keys = createKeyStore({ env: (n) => (n === "GEMINI_API_KEY" ? "test-gemini-key" : undefined), home: "/nonexistent/sr" });
    const engine = createDecisionRouter(keys, { fetchImpl, now: () => now, ledger });
    expect(await engine.classify("q", new Date(now), new AbortController().signal)).toBeNull();
    expect(await engine.gate("q", [HIT(0)], null, new AbortController().signal)).toBeNull();
    expect(posts).toBe(1);
    expect(ledger.cooldown(GEMINI.ledgerId, now)).toMatchObject({ reason: "throttled", untilTs: now + 90_000 });
    now += 91_000;
    await engine.classify("q", new Date(now), new AbortController().signal);
    expect(posts).toBe(2);
    ledger.close();
  });

  test("non-transient replies break the 3-in-a-row transient failure streak", async () => {
    const statuses = [503, 503, 400, 503, 200];
    let posts = 0;
    let now = 2_000_000;
    const ledger = new Ledger(":memory:");
    const fetchImpl = (async () => {
      const status = statuses[posts++] ?? 200;
      if (status === 200) {
        return Response.json({ answers: { kind: { choice: "entity", confidence: 0.9 } } });
      }
      return new Response("err", { status });
    }) as unknown as typeof fetch;
    const keys = createKeyStore({ env: (n) => (n === "GEMINI_API_KEY" ? "test-gemini-key" : undefined), home: "/nonexistent/sr" });
    const engine = createDecisionRouter(keys, { fetchImpl, now: () => now, ledger });
    for (let i = 0; i < 4; i++) {
      now += 1000;
      expect(await engine.classify("q", new Date(now), new AbortController().signal)).toBeNull();
    }
    expect(ledger.cooldown(GEMINI.ledgerId, now)).toBeNull();
    now += 1000;
    expect((await engine.classify("q", new Date(now), new AbortController().signal))?.kind).toBe("entity");
    expect(posts).toBe(5);
    ledger.close();
  });
});
