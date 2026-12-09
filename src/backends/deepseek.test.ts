import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { createDeepseek, deepseekQuery, parseDeepseekResults } from "./deepseek.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";

// guessed (not recorded): the response sample in https://api-docs.deepseek.com/guides/search/ (2026-11-17); the service is paid per call, so no live answer is stored.
const SAMPLE = {
  results: [
    {
      rerank_score: 2.4,
      title: "DeepSeek V4 model released",
      url: "https://example.com/deepseek-v4",
      snippet: "DeepSeek V4 is now available, with tool calling and long-context support.",
      summary: "DeepSeek has released the V4 model. The release adds improved tool calling and long-context support for agent workflows.",
      content: "DeepSeek V4 is now generally available...",
      site_name: "Example News",
      site_icon: "https://example.com/favicon.ico",
      date: "2026-06-01T00:00:00+00:00",
      authority: 3,
    },
  ],
};

describe("deepseek", () => {
  test("is enabled only when a key is present", () => {
    expect(createDeepseek(() => undefined).enabled()).toBe(false);
    expect(createDeepseek(() => "").enabled()).toBe(false);
    expect(createDeepseek(() => KEY).enabled()).toBe(true);
  });

  test("a call without a key fails permanently and sends nothing", async () => {
    // synthetic: an empty body that must never be read; no request may leave without a key.
    const stub = stubFetch(() => json({}));
    expect(await createDeepseek(() => undefined, stub.fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: false });
    expect(stub.calls).toHaveLength(0);
  });

  test("posts the query with a bearer key and maps the official sample", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    const out = await createDeepseek(() => KEY, stub.fetchImpl).search({ ...REQUEST, query: "DeepSeek V4 release", maxResults: 5 }, signal);
    expect(out).toEqual({
      type: "hits",
      hits: [
        {
          title: "DeepSeek V4 model released",
          url: "https://example.com/deepseek-v4",
          snippet: "DeepSeek V4 is now available, with tool calling and long-context support.",
          date: "2026-06-01",
          backend: "deepseek",
        },
      ],
    });
    const call = stub.calls[0]!;
    expect(call).toMatchObject({ url: "https://api.deepseek.com/v1/tools/search", method: "POST" });
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.body).toEqual({ query: "DeepSeek V4 release", count: 5 });
  });

  test("falls back to the summary when the snippet is empty", () => {
    // synthetic: a blank snippet beside a summary, and a body whose `results` is not a list.
    expect(parseDeepseekResults({ results: [{ title: "t", url: "https://e.com", snippet: "  ", summary: "long summary", date: null }] }, 3)).toEqual([
      { title: "t", url: "https://e.com", snippet: "long summary", date: null },
    ]);
    expect(parseDeepseekResults({ results: "no" }, 3)).toBeNull();
  });

  test("site and after go into the query as operators, and the text gives way at 128 characters", () => {
    expect(deepseekQuery({ ...REQUEST, query: "tail latency", site: "acm.org", after: "2026-01-01" })).toBe("tail latency site:acm.org after:2026-01-01");
    const long = deepseekQuery({ ...REQUEST, query: "x".repeat(300), site: "acm.org" });
    expect(Array.from(long)).toHaveLength(128);
    expect(long.endsWith(" site:acm.org")).toBe(true);
    expect(Array.from(deepseekQuery({ ...REQUEST, query: "中".repeat(200) }))).toHaveLength(128);
  });

  test("402 (no balance) is a permanent failure, not quota", async () => {
    // guessed (not recorded): the 402 listed in https://api-docs.deepseek.com/guides/search/ for an account without balance; its body is assumed, and an empty balance is not provoked on purpose.
    const body = { error: { message: "Insufficient Balance", type: "invalid_request_error", param: null, code: "invalid_request_error" } };
    const out = await createDeepseek(() => KEY, stubFetch(() => json(body, { status: 402 })).fetchImpl).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "failed", transient: false, detail: expect.stringContaining("402") });
  });

  test("429 is throttled, 401 is permanent, 400 is rejected, 504 is transient", async () => {
    // guessed (not recorded): the 429 (with Retry-After), 401 and 400 listed in https://api-docs.deepseek.com/guides/search/, and a 504 that falls to the generic HTTP rules; the body is a placeholder.
    const run = async (status: number, headers: Record<string, string> = {}) =>
      createDeepseek(() => KEY, stubFetch(() => json({ error: { message: "x" } }, { status, headers })).fetchImpl).search(REQUEST, signal);
    expect(await run(429, { "retry-after": "2" })).toMatchObject({ type: "throttled", retryAfterMs: 2000 });
    expect(await run(401)).toMatchObject({ type: "failed", transient: false });
    expect(await run(400)).toMatchObject({ type: "rejected" });
    expect(await run(504)).toMatchObject({ type: "failed", transient: true });
  });

  test("no match is an empty array and means empty", async () => {
    // guessed (not recorded): a no-match answer, HTTP 200 with an empty array, as https://api-docs.deepseek.com/guides/search/ describes it.
    expect(await createDeepseek(() => KEY, stubFetch(() => json({ results: [] })).fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
  });

  test("a body that is not the documented shape is a transient failure", async () => {
    // synthetic: a body that is not the documented shape.
    expect(await createDeepseek(() => KEY, stubFetch(() => json({ weird: true })).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
  });

  test("it is paid: $0.75 per 1,000 calls, recorded per call", () => {
    const backend = createDeepseek(() => KEY);
    expect(backend).toMatchObject({ id: "deepseek", family: "deepseek", general: true, semanticOnly: false, specialties: [], budget: { type: "paid", usdPerCall: 0.00075 } });
    expect(backend.costOf(REQUEST)).toBe(0.00075);
  });
});
