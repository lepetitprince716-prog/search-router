import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { json, stubFetch } from "./stub.ts";
import { createTinyfish, parseTinyfishResults, tinyfishFailure, tinyfishUrl } from "./tinyfish.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";

// Response sample from https://docs.tinyfish.ai/search-api (2026-11-17).
const SAMPLE = {
  query: "web automation tools",
  results: [
    {
      position: 1,
      site_name: "tinyfish.ai",
      title: "TinyFish — AI Web Automation Platform",
      snippet: "Automate any website with natural language instructions...",
      url: "https://tinyfish.ai",
    },
  ],
  total_results: 10,
  page: 0,
};

describe("tinyfish", () => {
  test("is enabled only when a key is present", () => {
    expect(createTinyfish(() => undefined).enabled()).toBe(false);
    expect(createTinyfish(() => "").enabled()).toBe(false);
    expect(createTinyfish(() => KEY).enabled()).toBe(true);
  });

  test("a call without a key fails permanently and sends nothing", async () => {
    const stub = stubFetch(() => json({}));
    expect(await createTinyfish(() => undefined, stub.fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: false });
    expect(stub.calls).toHaveLength(0);
  });

  test("GETs the search with the key in X-API-Key and maps the official sample", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    const out = await createTinyfish(() => KEY, stub.fetchImpl).search({ ...REQUEST, query: "web automation tools" }, signal);
    expect(out).toEqual({
      type: "hits",
      hits: [
        {
          title: "TinyFish — AI Web Automation Platform",
          url: "https://tinyfish.ai",
          snippet: "Automate any website with natural language instructions...",
          date: null,
          backend: "tinyfish",
        },
      ],
    });
    const call = stub.calls[0]!;
    expect(call).toMatchObject({ url: "https://api.search.tinyfish.ai?query=web+automation+tools", method: "GET" });
    expect(call.headers["x-api-key"]).toBe(KEY);
    expect(call.body).toBeUndefined();
  });

  test("after becomes after_date and site a site: operator in the query; a result date is kept", () => {
    expect(tinyfishUrl("a b", "2026-11-01", "example.com")).toBe("https://api.search.tinyfish.ai?query=a+b+site%3Aexample.com&after_date=2026-11-01");
    expect(tinyfishUrl("a b", null, null)).toBe("https://api.search.tinyfish.ai?query=a+b");
    expect(parseTinyfishResults({ results: [{ title: "t", url: "https://e.com", snippet: "s", date: "2026-11-02T10:00:00Z" }, "junk", null] }, 5)).toEqual([
      { title: "t", url: "https://e.com", snippet: "s", date: "2026-11-02T10:00:00Z" },
    ]);
    expect(parseTinyfishResults({ nope: 1 }, 5)).toBeNull();
  });

  test("402 is quota and rests the backend until the next 00:00 UTC; Retry-After wins when sent", async () => {
    const run = async (headers: Record<string, string>) =>
      createTinyfish(() => KEY, stubFetch(() => json({ error: { code: "INSUFFICIENT_CREDITS" } }, { status: 402, headers })).fetchImpl).search(REQUEST, signal);
    const out = await run({});
    expect(out).toMatchObject({ type: "quota" });
    const resumeAt = (out as { resumeAt: number }).resumeAt;
    expect(resumeAt % 86_400_000).toBe(0);
    expect(resumeAt).toBeGreaterThan(Date.now());
    expect(resumeAt - Date.now()).toBeLessThanOrEqual(86_400_000);
    const withRetry = await run({ "retry-after": "120" });
    expect((withRetry as { resumeAt: number }).resumeAt).toBeLessThan(Date.now() + 130_000);
  });

  test("tinyfishFailure only touches a quota without a resume time", () => {
    const now = Date.parse("2026-11-17T12:00:00Z");
    expect(tinyfishFailure({ type: "quota", resumeAt: null, detail: "" }, now)).toMatchObject({ resumeAt: Date.parse("2026-11-18T00:00:00Z") });
    expect(tinyfishFailure({ type: "quota", resumeAt: 5, detail: "" }, now)).toMatchObject({ resumeAt: 5 });
    expect(tinyfishFailure({ type: "rejected", detail: "x" }, now)).toEqual({ type: "rejected", detail: "x" });
  });

  test("429 is throttled, 401 is permanent, 400 is rejected, 503 is transient", async () => {
    const run = async (status: number, headers: Record<string, string> = {}) =>
      createTinyfish(() => KEY, stubFetch(() => json({ error: { code: "RATE_LIMIT_EXCEEDED" } }, { status, headers })).fetchImpl).search(REQUEST, signal);
    expect(await run(429, { "retry-after": "7" })).toMatchObject({ type: "throttled", retryAfterMs: 7000 });
    expect(await run(401)).toMatchObject({ type: "failed", transient: false });
    expect(await run(400)).toMatchObject({ type: "rejected" });
    expect(await run(503)).toMatchObject({ type: "failed", transient: true });
  });

  test("an empty list is empty; a body without results is a transient failure", async () => {
    expect(await createTinyfish(() => KEY, stubFetch(() => json({ results: [] })).fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
    expect(await createTinyfish(() => KEY, stubFetch(() => json({ weird: true })).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
  });

  test("site filter runs before maxResults truncation", async () => {
    const stub = stubFetch(() =>
      json({
        results: [
          { title: "elsewhere", url: "https://elsewhere.example/p", snippet: "a" },
          { title: "wanted", url: "https://wanted.example/p", snippet: "b" },
        ],
      }),
    );
    const out = await createTinyfish(() => KEY, stub.fetchImpl).search({ ...REQUEST, site: "wanted.example", maxResults: 1 }, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ title: "wanted", url: "https://wanted.example/p" }] });
  });

  test("metadata", () => {
    const backend = createTinyfish(() => KEY);
    expect(backend).toMatchObject({ id: "tinyfish", family: "tinyfish", general: true, semanticOnly: false, specialties: [], budget: { type: "unmetered" } });
    expect(backend.costOf(REQUEST)).toBe(1);
  });
});
