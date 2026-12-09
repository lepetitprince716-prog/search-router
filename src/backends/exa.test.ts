import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { createExa, exaBody, parseExaResults } from "./exa.ts";
import { loadFixture, replay } from "./fixtures/fixture.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";
const search = loadFixture(import.meta.dir, "exa", "search");

describe("exa", () => {
  test("is enabled only when a key is present", () => {
    expect(createExa(() => undefined).enabled()).toBe(false);
    expect(createExa(() => "").enabled()).toBe(false);
    expect(createExa(() => KEY).enabled()).toBe(true);
  });

  test("body", () => {
    expect(exaBody("q", 5, null, null)).toEqual({ query: "q", type: "lite", numResults: 5, contents: { highlights: { maxCharacters: 500 } } });
    expect(exaBody("q", 5, "2026-02-01", "e.com")).toMatchObject({ startPublishedDate: "2026-02-01T00:00:00Z", includeDomains: ["e.com"] });
  });

  // guessed (not recorded): a result with several highlights, a text and a date, as documented at https://docs.exa.ai/reference/search;
  // the recorded answers carry one highlight each and no date at all.
  test("snippets prefer highlights over text", () => {
    expect(
      parseExaResults({ results: [{ title: "a", url: "https://e.com", highlights: ["h1", "h2"], text: "t", publishedDate: "2026-01-02T00:00:00.000Z" }, { title: "b", url: "https://f.com", text: "t2" }] }, 5),
    ).toEqual([
      { title: "a", url: "https://e.com", snippet: "h1 … h2", date: "2026-01-02T00:00:00.000Z" },
      { title: "b", url: "https://f.com", snippet: "t2", date: undefined },
    ]);
    expect(parseExaResults({}, 5)).toBeNull();
  });

  test("a recorded search is posted with x-api-key and becomes five hits whose snippets are the highlights", async () => {
    const { fetchImpl, calls } = replay(search);
    const out = await createExa(() => KEY, fetchImpl).search({ ...REQUEST, query: search.input, maxResults: 5 }, signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    const { hits } = out;
    expect(hits.map((h) => [h.title, h.url])).toEqual([
      ["Write-Ahead Logging", "https://www.sqlite.org/wal.html"],
      ["Isolation In SQLite", "https://sqlite.org/isolation.html"],
      ["Enabling WAL mode for SQLite database files | Simon Willison’s TILs", "https://til.simonwillison.net/sqlite/enabling-wal-mode"],
      ["How SQLite Scales Read Concurrency", "https://fly.io/blog/sqlite-internals-wal/"],
      ["WAL-mode File Format", "https://www.sqlite.org/walformat.html"],
    ]);
    expect(hits.every((h) => h.backend === "exa")).toBe(true);
    // A search of the `lite` type answers without a `publishedDate`.
    expect(hits.map((h) => h.date)).toEqual([null, null, null, null, null]);
    // The first highlight is 1,487 characters over several lines: one line cut at 500.
    expect(hits[0]!.snippet.startsWith("There are advantages and disadvantages to using WAL instead of a rollback journal. Advantages include: 1. WAL is")).toBe(true);
    expect(hits[0]!.snippet).toHaveLength(500);
    expect(hits[0]!.snippet.endsWith("…")).toBe(true);
    expect(hits[4]!.snippet.startsWith('## 1.2. ... The write-ahead log or "wal" file is a roll-forward journal')).toBe(true);
    expect(hits.some((h) => h.snippet.includes("\n"))).toBe(false);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://api.exa.ai/search", method: "POST" });
    expect(calls[0]!.headers["x-api-key"]).toBe(KEY);
    expect(calls[0]!.body).toEqual(search.exchanges[0]!.request.body);
  });

  // synthetic: a result with a date in the documented form, which the recorded answers never carry.
  test("a publishedDate becomes an ISO date", async () => {
    const stub = stubFetch(() => json({ results: [{ title: "T", url: "https://e.com/1", highlights: ["h"], publishedDate: "2026-04-04T00:00:00.000Z" }] }));
    const out = await createExa(() => KEY, stub.fetchImpl).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "exa", snippet: "h", date: "2026-04-04" }] });
  });

  test("a call without a key sends nothing", async () => {
    const stub = stubFetch(() => json({}));
    expect(await createExa(() => undefined, stub.fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: false });
    expect(stub.calls).toHaveLength(0);
  });

  // guessed (not recorded): the status codes are those documented at https://docs.exa.ai/reference/search; a spent balance or a rate limit cannot be provoked harmlessly.
  test("402 is quota, 429 is throttled", async () => {
    const run = async (status: number) => createExa(() => KEY, stubFetch(() => new Response("x", { status })).fetchImpl).search(REQUEST, signal);
    expect(await run(402)).toMatchObject({ type: "quota" });
    expect(await run(429)).toMatchObject({ type: "throttled" });
  });

  test("metadata: semantic only, specialist for similar", () => {
    expect(createExa(() => KEY)).toMatchObject({ id: "exa", specialties: ["similar"], general: true, semanticOnly: true, budget: { type: "monthly" } });
  });
});
