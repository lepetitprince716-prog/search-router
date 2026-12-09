import { describe, expect, test } from "bun:test";
import type { Outcome } from "../outcome.ts";
import { REQUEST } from "../route/fakes.ts";
import { loadFixture, replay } from "./fixtures/fixture.ts";
import { json, stubFetch } from "./stub.ts";
import { createTavily } from "./tavily.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";

const search = loadFixture(import.meta.dir, "tavily", "search");
const blankQuery = loadFixture(import.meta.dir, "tavily", "blank-query");

function hitsOf(outcome: Outcome) {
  if (outcome.type !== "hits") throw new Error(`expected hits, got ${outcome.type}`);
  return outcome.hits;
}

describe("tavily", () => {
  test("is enabled only when a key is present", () => {
    expect(createTavily(() => undefined).enabled()).toBe(false);
    expect(createTavily(() => "").enabled()).toBe(false);
    expect(createTavily(() => KEY).enabled()).toBe(true);
  });

  test("a call without a key fails permanently and sends nothing", async () => {
    const stub = stubFetch(() => json({}));
    expect(await createTavily(() => undefined, stub.fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: false });
    expect(stub.calls).toHaveLength(0);
  });

  test("a recorded search is posted with a bearer key and becomes five hits with ISO dates", async () => {
    const { fetchImpl, calls } = replay(search);
    const out = await createTavily(() => KEY, fetchImpl).search({ ...REQUEST, query: search.input, maxResults: 5 }, signal);
    const hits = hitsOf(out);
    expect(hits.map((h) => h.url)).toEqual([
      "https://coddy.tech/docs/zh/sqlite/wal-mode-and-concurrency",
      "https://openvela.csdn.net/69c4b1e80a2f6a37c59a971d.html",
      "https://cloud.tencent.com/developer/article/2438300",
      "https://databasesample.com/blog/sqlite-wal-mode-explained-readers-writers-checkpoints-and-files",
      "https://dpkdb.com/article/what-is-wal-mode-in-sqlite-and-when-should-i-use-it",
    ]);
    // The service dates results in RFC 822 form ("Sun, 03 May 2026 00:00:00 GMT") and leaves some out.
    expect(hits.map((h) => h.date)).toEqual(["2026-05-03", "2026-02-28", null, "2026-12-03", "2026-10-12"]);
    expect(hits.every((h) => h.backend === "tavily")).toBe(true);
    expect(hits[3]).toMatchObject({ title: "SQLite WAL Mode Explained: Readers, Writers, Checkpoints and Files" });
    // The content is several chunks over many lines: the snippet is one line cut at 500 characters.
    expect(hits[0]!.snippet.startsWith("# 默认模式及其局限 默认情况下，SQLite 使用回滚日志（rollback journal）")).toBe(true);
    expect(hits[0]!.snippet).toHaveLength(500);
    expect(hits[0]!.snippet.endsWith("…")).toBe(true);
    expect(hits.some((h) => h.snippet.includes("\n"))).toBe(false);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://api.tavily.com/search", method: "POST" });
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.body).toEqual(search.exchanges[0]!.request.body);
  });

  test("a recorded blank query is answered with HTTP 400 and is rejected, not a failure of the backend", async () => {
    const { fetchImpl, calls } = replay(blankQuery);
    const out = await createTavily(() => KEY, fetchImpl).search({ ...REQUEST, query: blankQuery.input, maxResults: 5 }, signal);
    expect(out).toEqual({ type: "rejected", detail: 'HTTP 400: {"detail":{"error":"Query is missing."}}' });
    expect(calls[0]!.body).toEqual(blankQuery.exchanges[0]!.request.body);
  });

  // synthetic: a result without a usable address is dropped, one without a date keeps `null`.
  test("a result whose URL is not an address is dropped", async () => {
    const stub = stubFetch(() => json({ results: [{ title: "T", url: "https://e.com/1", content: "c", published_date: null }, { title: "bad", url: "x" }] }));
    const out = await createTavily(() => KEY, stub.fetchImpl).search({ ...REQUEST, query: "q", maxResults: 4 }, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "tavily", title: "T", date: null }] });
  });

  // guessed (not recorded): status meanings from https://docs.tavily.com/documentation/api-credits and
  // https://docs.tavily.com/documentation/api-reference/endpoint/search; an exhausted plan or a bad key cannot be provoked harmlessly.
  test("432 and 433 are quota, 429 is throttled, 401 is permanent", async () => {
    const run = async (status: number) =>
      createTavily(() => KEY, stubFetch(() => new Response("x", { status, headers: status === 429 ? { "retry-after": "7" } : {} })).fetchImpl).search(REQUEST, signal);
    expect(await run(432)).toMatchObject({ type: "quota" });
    expect(await run(433)).toMatchObject({ type: "quota" });
    expect(await run(429)).toMatchObject({ type: "throttled", retryAfterMs: 7000 });
    expect(await run(401)).toMatchObject({ type: "failed", transient: false });
  });

  // guessed (not recorded): the documented response with an empty `results` array (https://docs.tavily.com/documentation/api-reference/endpoint/search).
  test("empty results", async () => {
    expect(await createTavily(() => KEY, stubFetch(() => json({ results: [] })).fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
  });

  test("metadata", () => {
    expect(createTavily(() => KEY)).toMatchObject({ id: "tavily", family: "tavily", general: true, budget: { type: "monthly", limit: 1000 } });
  });
});
