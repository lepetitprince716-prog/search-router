import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { json, stubFetch } from "./stub.ts";
import { createTavily } from "./tavily.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";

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

  test("posts the search with a bearer key and maps results", async () => {
    const stub = stubFetch(() => json({ results: [{ title: "T", url: "https://e.com/1", content: "c", published_date: null }, { title: "bad", url: "x" }] }));
    const out = await createTavily(() => KEY, stub.fetchImpl).search({ ...REQUEST, query: "q", maxResults: 4 }, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "tavily", title: "T", date: null }] });
    const call = stub.calls[0]!;
    expect(call).toMatchObject({ url: "https://api.tavily.com/search", method: "POST" });
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.body).toEqual({ query: "q", max_results: 4, include_published_date: true, search_depth: "basic", topic: "general" });
  });

  test("432 and 433 are quota, 429 is throttled, 401 is permanent", async () => {
    const run = async (status: number) =>
      createTavily(() => KEY, stubFetch(() => new Response("x", { status, headers: status === 429 ? { "retry-after": "7" } : {} })).fetchImpl).search(REQUEST, signal);
    expect(await run(432)).toMatchObject({ type: "quota" });
    expect(await run(433)).toMatchObject({ type: "quota" });
    expect(await run(429)).toMatchObject({ type: "throttled", retryAfterMs: 7000 });
    expect(await run(401)).toMatchObject({ type: "failed", transient: false });
  });

  test("empty results", async () => {
    expect(await createTavily(() => KEY, stubFetch(() => json({ results: [] })).fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
  });

  test("metadata", () => {
    expect(createTavily(() => KEY)).toMatchObject({ id: "tavily", family: "tavily", general: true, budget: { type: "monthly", limit: 1000 } });
  });
});
