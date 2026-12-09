import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { loadFixture, replay } from "./fixtures/fixture.ts";
import { McpClient } from "./mcp.ts";
import { createParallel } from "./parallel.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";
const search = loadFixture(import.meta.dir, "parallel", "search");
const blankQuery = loadFixture(import.meta.dir, "parallel", "blank-query");

// guessed (not recorded): the response sample in the Parallel search OpenAPI reference (https://docs.parallel.ai/api-reference/search/search, 2026-11-17);
// the recorded answers are in fixtures/parallel.
const SAMPLE = {
  search_id: "search_fcb2b4f3c75e418687bccaa1a8381331",
  results: [{ url: "https://www.example.com", title: "Sample webpage title", publish_date: "2024-01-15", excerpts: ["Sample excerpt 1", "Sample excerpt 2"] }],
  warnings: null,
  usage: [{ name: "sku_search", count: 1 }],
  session_id: "session_fcb2b4f3c75e418687bccaa1a8381331",
};

/** An MCP client whose network must stay unused when a key is set. */
function untouchedMcp(): { client: McpClient; calls: number[] } {
  const calls: number[] = [];
  const fetchImpl = (async () => {
    calls.push(1);
    return new Response("{}");
  }) as unknown as typeof fetch;
  return { client: new McpClient({ url: "https://x.test", session: true, fetchImpl }), calls };
}

describe("parallel with a key", () => {
  test("a recorded search is posted to the REST endpoint with x-api-key and mode fast, and the first five of ten results become hits", async () => {
    const { fetchImpl, calls } = replay(search);
    const mcp = untouchedMcp();
    const out = await createParallel(() => KEY, mcp.client, fetchImpl).search({ ...REQUEST, query: search.input, maxResults: 5 }, signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    const { hits } = out;
    expect((search.exchanges[0]!.response.body as { json: { results: unknown[] } }).json.results).toHaveLength(10);
    expect(hits.map((h) => [h.title, h.url])).toEqual([
      ["Write-Ahead Logging", "https://www.sqlite.org/wal.html"],
      ["WAL-mode File Format", "https://www.sqlite.org/walformat.html"],
      ["Pragma statements supported by SQLite", "https://www.sqlite.org/pragma.html"],
      ["Database File Format", "https://www.sqlite.org/fileformat.html"],
      ["SQLite WAL Mode: How Write-Ahead Logging Works and When to Use It - SQL Docs", "https://sqldocs.org/sqlite-write-ahead-logging"],
    ]);
    expect(hits.every((h) => h.backend === "parallel")).toBe(true);
    // `publish_date` is null for most results and a plain date for the others.
    expect(hits.map((h) => h.date)).toEqual([null, null, null, null, "2026-10-07"]);
    // Each result has one excerpt of 700 to 5,000 characters: the snippet is cut to at most 500 and says so.
    expect(hits[0]!.snippet.startsWith("7. There is the extra operation of [checkpointing](sqlite.org/wal.html) which, though automatic by default")).toBe(true);
    expect(hits.every((h) => h.snippet.length <= 500 && h.snippet.length >= 490 && h.snippet.endsWith("…"))).toBe(true);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://api.parallel.ai/v1/search", method: "POST" });
    expect(calls[0]!.headers["x-api-key"]).toBe(KEY);
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[0]!.body).toEqual(search.exchanges[0]!.request.body);
    expect(mcp.calls).toHaveLength(0);
  });

  test("a recorded blank query is answered with HTTP 422 and is rejected, not a failure of the backend", async () => {
    const { fetchImpl, calls } = replay(blankQuery);
    const out = await createParallel(() => KEY, untouchedMcp().client, fetchImpl).search({ ...REQUEST, query: blankQuery.input, maxResults: 5 }, signal);
    expect(out).toMatchObject({ type: "rejected" });
    expect((out as { detail: string }).detail).toContain("search_queries must be a non-empty list of non-empty strings.");
    expect(calls[0]!.body).toEqual(blankQuery.exchanges[0]!.request.body);
  });

  test("the sample from the reference maps to one hit, and after becomes part of the objective", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    const out = await createParallel(() => KEY, untouchedMcp().client, stub.fetchImpl).search({ ...REQUEST, query: "q", after: "2026-01-01" }, signal);
    expect(out).toEqual({
      type: "hits",
      hits: [{ title: "Sample webpage title", url: "https://www.example.com", snippet: "Sample excerpt 1 Sample excerpt 2", date: "2024-01-15", backend: "parallel" }],
    });
    expect(stub.calls[0]!.body).toEqual({
      objective: "q Only results published on or after 2026-01-01.",
      search_queries: ["q"],
      mode: "fast",
    });
  });

  test("the budget is monthly, 5,000; without a key it stays unknown; the key is read on every call", () => {
    let key: string | undefined;
    const backend = createParallel(() => key, untouchedMcp().client);
    expect(backend.budget).toEqual({ type: "unknown" });
    key = KEY;
    expect(backend.budget).toEqual({ type: "monthly", limit: 5000 });
    expect(backend).toMatchObject({ id: "parallel", family: "parallel", general: true });
    expect(backend.enabled()).toBe(true);
  });

  test("it keeps the anonymous endpoint and no REST call without a key", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    const mcp = untouchedMcp();
    await createParallel(() => undefined, mcp.client, stub.fetchImpl).search(REQUEST, signal);
    expect(stub.calls).toHaveLength(0);
    expect(mcp.calls.length).toBeGreaterThan(0);
  });

  test("warm opens no MCP session when a key is set, and warms the REST origin instead", async () => {
    const stub = stubFetch(() => new Response(null, { status: 401 }));
    const mcp = untouchedMcp();
    await createParallel(() => KEY, mcp.client, stub.fetchImpl).warm!();
    expect(mcp.calls).toHaveLength(0);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]).toMatchObject({ url: "https://api.parallel.ai", method: "HEAD" });
    expect(stub.calls[0]!.headers["x-api-key"]).toBeUndefined();
  });

  test("without a key, warm opens the MCP session and sends no REST request", async () => {
    const stub = stubFetch(() => new Response(null, { status: 401 }));
    const mcp = untouchedMcp();
    await createParallel(() => undefined, mcp.client, stub.fetchImpl).warm!();
    expect(mcp.calls.length).toBeGreaterThan(0);
    expect(stub.calls).toHaveLength(0);
  });

  // guessed (not recorded): the status codes and the error body of https://docs.parallel.ai/api-reference/search/search; only the 422 for a blank query has been seen (blank-query).
  test("402 is quota until the 1st, 429 throttled, 401 permanent, 422 rejected", async () => {
    const run = async (status: number) =>
      createParallel(() => KEY, untouchedMcp().client, stubFetch(() => json({ type: "error", error: { ref_id: "r", message: "m" } }, { status })).fetchImpl).search(REQUEST, signal);
    expect(await run(402)).toMatchObject({ type: "quota" });
    expect(await run(429)).toMatchObject({ type: "throttled" });
    expect(await run(401)).toMatchObject({ type: "failed", transient: false });
    expect(await run(422)).toMatchObject({ type: "rejected" });
  });

  // guessed (not recorded): an empty `results` list in the documented shape. synthetic: a body of another shape.
  test("an empty list is empty; another shape is a transient failure", async () => {
    const run = async (body: unknown) => createParallel(() => KEY, untouchedMcp().client, stubFetch(() => json(body)).fetchImpl).search(REQUEST, signal);
    expect(await run({ results: [] })).toEqual({ type: "empty" });
    expect(await run({ nope: 1 })).toMatchObject({ type: "failed", transient: true });
  });
});
