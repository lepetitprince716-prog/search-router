import { describe, expect, test } from "bun:test";
import { allBackends } from "../backends/registry.ts";
import { json, stubFetch } from "../backends/stub.ts";
import { createTavily } from "../backends/tavily.ts";
import { CATALOG } from "../keys/catalog.ts";
import type { KeyName } from "../keys/names.ts";
import { createKeyStore } from "../keys/store.ts";
import { Ledger } from "../ledger/store.ts";
import { classify } from "../query/classify.ts";
import { createJinaReader } from "../read/jina.ts";
import { createProbe, probeQuery, PROBE_URL, type ProbeDeps } from "./probe.ts";

const NOW = Date.UTC(2026, 10, 29, 12, 0);
const KEY = "test-key-000";

function keysFor(...names: KeyName[]) {
  return createKeyStore({ env: (n) => ((names as string[]).includes(n) ? KEY : undefined), home: "/nonexistent/search-router-test" });
}

function setup(names: KeyName[], answer: Parameters<typeof stubFetch>[0]) {
  const stub = stubFetch(answer);
  const keys = keysFor(...names);
  const ledger = new Ledger(":memory:");
  const deps: ProbeDeps = {
    keys,
    ledger,
    backends: [createTavily(() => keys.get("TAVILY_API_KEY"), stub.fetchImpl)],
    readers: [createJinaReader(() => keys.get("JINA_API_KEY"), stub.fetchImpl)],
    fetchImpl: stub.fetchImpl,
    now: () => NOW,
  };
  return { stub, ledger, probe: createProbe(deps) };
}

function decisionAnswer(body: unknown): Response {
  const { model, questions } = body as { model: string; questions: Record<string, unknown> };
  const answers = Object.fromEntries(Object.keys(questions).map((name) => [name, { type: "noul", noul: 0.9, confidence: 0.9 }]));
  return json({ model, answers });
}

describe("search keys", () => {
  test("a one-result search with the key is written as spend and reports the result count", async () => {
    const { stub, ledger, probe } = setup(["TAVILY_API_KEY"], () =>
      json({ results: [{ title: "Python", url: "https://www.python.org/", content: "c", published_date: null }] }),
    );
    const result = await probe("tavily");
    expect(result).toEqual({ ok: true, detail: 'tavily: 1 result for "Python programming language" in 0 ms' });
    expect(stub.calls[0]).toMatchObject({ url: "https://api.tavily.com/search", body: { max_results: 1 } });
    expect(stub.calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(ledger.summary(0)).toEqual([{ backend: "tavily", outcome: "hits", calls: 1, cost: 1 }]);
    expect(ledger.cooldowns(NOW)).toEqual([]);
  });

  test("a refused key is reported and written as spend, and sets no cooldown", async () => {
    const { ledger, probe } = setup(["TAVILY_API_KEY"], () => new Response("unauthorized", { status: 401 }));
    const result = await probe("tavily");
    expect(result.ok).toBe(false);
    expect(result.detail).toStartWith("tavily: failed: ");
    expect(result.detail).not.toContain(KEY);
    expect(ledger.summary(0)).toEqual([{ backend: "tavily", outcome: "failed", calls: 1, cost: 1 }]);
    expect(ledger.cooldowns(NOW)).toEqual([]);
  });

  test("a throttled key sets no cooldown either, also three times in a row", async () => {
    const { ledger, probe } = setup(["TAVILY_API_KEY"], () => new Response("slow down", { status: 429, headers: { "retry-after": "60" } }));
    for (let i = 0; i < 3; i++) expect((await probe("tavily")).detail).toStartWith("tavily: throttled: ");
    expect(ledger.summary(0)).toEqual([{ backend: "tavily", outcome: "throttled", calls: 3, cost: 3 }]);
    expect(ledger.cooldowns(NOW)).toEqual([]);
  });

  test("without the key nothing is sent, even for a backend that also works without one", async () => {
    const { stub, ledger, probe } = setup([], () => json({ results: [] }));
    expect(await probe("tavily")).toEqual({ ok: false, detail: "TAVILY_API_KEY is not set" });
    expect(await probe("github")).toEqual({ ok: false, detail: "GITHUB_TOKEN is not set" });
    expect(stub.calls).toHaveLength(0);
    expect(ledger.summary(0)).toEqual([]);
  });

  test("each search key is tried with a query its backend is strong for", () => {
    const keys = keysFor();
    const backends = allBackends(keys);
    const chosen = Object.fromEntries(
      CATALOG.filter((e) => e.role === "search").map((entry) => {
        const backend = backends.find((b) => b.id === entry.covers[0])!;
        const query = probeQuery(backend, NOW);
        if (!backend.general) {
          const classification = classify(query, new Date(NOW));
          expect(backend.specialties).toContain(classification.kind);
          expect(backend.fit?.({ query, need: "quick", after: null, site: null, newName: null, maxResults: 1 }, classification) ?? true).toBe(true);
        }
        return [entry.id, query];
      }),
    );
    expect(chosen).toMatchObject({
      tavily: "Python programming language",
      exa: "alternatives to Wikipedia",
      github: "ripgrep github repository",
      stackexchange: "TypeError: Cannot read properties of undefined",
      context7: "React hooks API reference",
      openalex: "attention is all you need paper",
      "semantic-scholar": "attention is all you need paper",
      baidu: "北京故宫博物院开放时间",
      bocha: "北京故宫博物院开放时间",
    });
  });
});

describe("read keys", () => {
  test("reads example.com with the key, written as spend", async () => {
    const { stub, ledger, probe } = setup(["JINA_API_KEY"], () => new Response("Title: Example Domain\n\nMarkdown Content:\nThis domain is for use in examples."));
    expect(await probe("jina")).toEqual({ ok: true, detail: `jina: read ${PROBE_URL} (35 characters) in 0 ms` });
    expect(stub.calls[0]!.url).toBe(`https://r.jina.ai/${PROBE_URL}`);
    expect(stub.calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(ledger.summary(0)).toEqual([{ backend: "jina", outcome: "hits", calls: 1, cost: 1 }]);
  });

  test("a failed read is reported and written as spend, with no cooldown", async () => {
    const { ledger, probe } = setup(["JINA_API_KEY"], () => new Response("no", { status: 429 }));
    for (let i = 0; i < 3; i++) {
      const result = await probe("jina");
      expect(result.ok).toBe(false);
      expect(result.detail).toStartWith("jina: throttled: ");
    }
    expect(ledger.summary(0)).toEqual([{ backend: "jina", outcome: "throttled", calls: 3, cost: 3 }]);
    expect(ledger.cooldowns(NOW)).toEqual([]);
  });
});

describe("decision keys", () => {
  test("a one-question decision names the model that answered", async () => {
    const { stub, ledger, probe } = setup(["GEMINI_API_KEY"], (request) => decisionAnswer(request.body));
    expect(await probe("gemini")).toEqual({ ok: true, detail: "gemini-decision-1 answered in 0 ms" });
    expect(stub.calls).toHaveLength(1);
    expect(ledger.summary(0)).toEqual([{ backend: "gemini-decision", outcome: "hits", calls: 1, cost: 1 }]);
  });

  test("a failed decision is reported and written as spend, with no cooldown", async () => {
    const { ledger, probe } = setup(["JEV_API_KEY"], () => new Response(JSON.stringify({ detail: "no credits" }), { status: 402 }));
    const result = await probe("jev");
    expect(result.ok).toBe(false);
    expect(result.detail).not.toContain(KEY);
    expect(ledger.summary(0)).toEqual([{ backend: "jev-decision", outcome: "quota", calls: 1, cost: 1 }]);
    expect(ledger.cooldowns(NOW)).toEqual([]);
  });
});

test("an id outside the catalog is refused without a call", async () => {
  const { stub, probe } = setup(["TAVILY_API_KEY"], () => json({}));
  expect(await probe("you")).toEqual({ ok: false, detail: 'unknown provider "you"' });
  expect(stub.calls).toHaveLength(0);
});
