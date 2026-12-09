import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { loadFixture, replay } from "./fixtures/fixture.ts";
import { json, stubFetch } from "./stub.ts";
import { createTinyfish, parseTinyfishResults, tinyfishFailure, tinyfishUrl } from "./tinyfish.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";
const search = loadFixture(import.meta.dir, "tinyfish", "search");
const blankQuery = loadFixture(import.meta.dir, "tinyfish", "blank-query");

// guessed (not recorded): the response sample in https://docs.tinyfish.ai/search-api (read 2026-11-17); the recorded answers are in fixtures/tinyfish.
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

  test("a recorded search is a GET with the key in X-API-Key; ten results come back and five become hits", async () => {
    const { fetchImpl, calls } = replay(search);
    const out = await createTinyfish(() => KEY, fetchImpl).search({ ...REQUEST, query: search.input, maxResults: 5 }, signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    const { hits } = out;
    // The service has no result count parameter: it answered with ten and the adapter keeps the five asked for.
    expect((search.exchanges[0]!.response.body as { json: { results: unknown[] } }).json.results).toHaveLength(10);
    expect(hits.map((h) => [h.title, h.url])).toEqual([
      ["Database File Format", "https://sqlite.org/fileformat2.html"],
      ["Understanding WAL Mode in SQLite: Boosting Performance in SQL CRUD Operations for iOS - Medium", "https://mohit-bhalla.medium.com/understanding-wal-mode-in-sqlite-boosting-performance-in-sql-crud-operations-for-ios-5a8bd8be93d2"],
      ["SQLite WAL Mode: How Write-Ahead Logging Works and When to Use It - SQL Docs", "https://sqldocs.org/sqlite-database/sqlite-write-ahead-logging"],
      ["SQLite WAL Mode Explained: Settings for Production", "https://blog.codercops.com/blog/sqlite-wal-mode-explained-production-settings-2026"],
      ["WAL-mode File Format", "https://sqlite.org/walformat.html"],
    ]);
    expect(hits.every((h) => h.backend === "tinyfish")).toBe(true);
    // Most results have no date; two have one, as an ISO timestamp ("2026-10-07T07:03:00Z") and as text ("Oct 12, 2026").
    expect(hits.map((h) => h.date)).toEqual([null, null, "2026-10-07", "2026-10-12", null]);
    expect(hits[1]!.snippet).toBe("Write-Ahead Logging (WAL) mode can be enabled, which allows concurrent reads and writes, reducing I/O overhead and improving responsiveness.");
    expect(hits[4]!.snippet.startsWith('The Write-Ahead-Log or "-wal" File The write-ahead log or "wal" file is a roll-forward journal')).toBe(true);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: search.exchanges[0]!.request.url, method: "GET" });
    expect(calls[0]!.headers["x-api-key"]).toBe(KEY);
    expect(calls[0]!.body).toBeUndefined();
  });

  test("a recorded blank query is answered with HTTP 400 INVALID_INPUT and is rejected, not a failure of the backend", async () => {
    const { fetchImpl, calls } = replay(blankQuery);
    const out = await createTinyfish(() => KEY, fetchImpl).search({ ...REQUEST, query: blankQuery.input, maxResults: 5 }, signal);
    expect(out).toMatchObject({ type: "rejected" });
    const { detail } = out as { detail: string };
    expect(detail).toContain("HTTP 400");
    expect(detail).toContain('"code":"INVALID_INPUT"');
    expect(detail).toContain("query is required");
    expect(calls[0]!.url).toBe(blankQuery.exchanges[0]!.request.url);
  });

  test("the official sample from the documentation maps to one hit", async () => {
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
    expect(stub.calls[0]).toMatchObject({ url: "https://api.search.tinyfish.ai?query=web+automation+tools", method: "GET" });
  });

  // synthetic: junk and null entries among the results, and a body that is not a result list.
  test("after becomes after_date and site a site: operator in the query; a result date is kept", () => {
    expect(tinyfishUrl("a b", "2026-11-01", "example.com")).toBe("https://api.search.tinyfish.ai?query=a+b+site%3Aexample.com&after_date=2026-11-01");
    expect(tinyfishUrl("a b", null, null)).toBe("https://api.search.tinyfish.ai?query=a+b");
    expect(parseTinyfishResults({ results: [{ title: "t", url: "https://e.com", snippet: "s", date: "2026-11-02T10:00:00Z" }, "junk", null] }, 5)).toEqual([
      { title: "t", url: "https://e.com", snippet: "s", date: "2026-11-02T10:00:00Z" },
    ]);
    expect(parseTinyfishResults({ nope: 1 }, 5)).toBeNull();
  });

  // guessed (not recorded): the 402 body and status follow https://docs.tinyfish.ai/search-api/reference; a spent daily allowance cannot be provoked harmlessly.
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

  // guessed (not recorded): status codes as in https://docs.tinyfish.ai/search-api/reference; only the 400 for a blank query has been seen (blank-query).
  test("429 is throttled, 401 is permanent, 400 is rejected, 503 is transient", async () => {
    const run = async (status: number, headers: Record<string, string> = {}) =>
      createTinyfish(() => KEY, stubFetch(() => json({ error: { code: "RATE_LIMIT_EXCEEDED" } }, { status, headers })).fetchImpl).search(REQUEST, signal);
    expect(await run(429, { "retry-after": "7" })).toMatchObject({ type: "throttled", retryAfterMs: 7000 });
    expect(await run(401)).toMatchObject({ type: "failed", transient: false });
    expect(await run(400)).toMatchObject({ type: "rejected" });
    expect(await run(503)).toMatchObject({ type: "failed", transient: true });
  });

  // guessed (not recorded): an empty result list in the documented shape. synthetic: a body without `results`.
  test("an empty list is empty; a body without results is a transient failure", async () => {
    expect(await createTinyfish(() => KEY, stubFetch(() => json({ results: [] })).fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
    expect(await createTinyfish(() => KEY, stubFetch(() => json({ weird: true })).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
  });

  // synthetic: two results from different sites, to see the site filter run before the cut to maxResults.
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
