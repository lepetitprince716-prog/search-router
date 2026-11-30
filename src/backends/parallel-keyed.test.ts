import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { McpClient } from "./mcp.ts";
import { createParallel } from "./parallel.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";

// Response sample from the Parallel search OpenAPI reference (https://docs.parallel.ai/api-reference/search/search, 2026-11-17).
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
  test("posts to the REST endpoint with x-api-key and mode fast, and maps the official sample", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    const mcp = untouchedMcp();
    const out = await createParallel(() => KEY, mcp.client, stub.fetchImpl).search({ ...REQUEST, query: "q", after: "2026-01-01" }, signal);
    expect(out).toEqual({
      type: "hits",
      hits: [{ title: "Sample webpage title", url: "https://www.example.com", snippet: "Sample excerpt 1 Sample excerpt 2", date: "2024-01-15", backend: "parallel" }],
    });
    const call = stub.calls[0]!;
    expect(call).toMatchObject({ url: "https://api.parallel.ai/v1/search", method: "POST" });
    expect(call.headers["x-api-key"]).toBe(KEY);
    expect(call.headers.authorization).toBeUndefined();
    expect(call.body).toEqual({
      objective: "q Only results published on or after 2026-01-01.",
      search_queries: ["q"],
      mode: "fast",
    });
    expect(mcp.calls).toHaveLength(0);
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

  test("402 is quota until the 1st, 429 throttled, 401 permanent, 422 rejected", async () => {
    const run = async (status: number) =>
      createParallel(() => KEY, untouchedMcp().client, stubFetch(() => json({ type: "error", error: { ref_id: "r", message: "m" } }, { status })).fetchImpl).search(REQUEST, signal);
    expect(await run(402)).toMatchObject({ type: "quota" });
    expect(await run(429)).toMatchObject({ type: "throttled" });
    expect(await run(401)).toMatchObject({ type: "failed", transient: false });
    expect(await run(422)).toMatchObject({ type: "rejected" });
  });

  test("an empty list is empty; another shape is a transient failure", async () => {
    const run = async (body: unknown) => createParallel(() => KEY, untouchedMcp().client, stubFetch(() => json(body)).fetchImpl).search(REQUEST, signal);
    expect(await run({ results: [] })).toEqual({ type: "empty" });
    expect(await run({ nope: 1 })).toMatchObject({ type: "failed", transient: true });
  });
});
