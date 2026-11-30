import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { createExa, exaBody, parseExaResults } from "./exa.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";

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

  test("snippets prefer highlights over text", () => {
    expect(
      parseExaResults({ results: [{ title: "a", url: "https://e.com", highlights: ["h1", "h2"], text: "t", publishedDate: "2026-01-02T00:00:00.000Z" }, { title: "b", url: "https://f.com", text: "t2" }] }, 5),
    ).toEqual([
      { title: "a", url: "https://e.com", snippet: "h1 … h2", date: "2026-01-02T00:00:00.000Z" },
      { title: "b", url: "https://f.com", snippet: "t2", date: undefined },
    ]);
    expect(parseExaResults({}, 5)).toBeNull();
  });

  test("posts with x-api-key and maps results", async () => {
    const stub = stubFetch(() => json({ results: [{ title: "T", url: "https://e.com/1", highlights: ["h"], publishedDate: "2026-04-04T00:00:00.000Z" }] }));
    const out = await createExa(() => KEY, stub.fetchImpl).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "exa", snippet: "h", date: "2026-04-04" }] });
    expect(stub.calls[0]).toMatchObject({ url: "https://api.exa.ai/search", method: "POST" });
    expect(stub.calls[0]!.headers["x-api-key"]).toBe(KEY);
  });

  test("a call without a key sends nothing", async () => {
    const stub = stubFetch(() => json({}));
    expect(await createExa(() => undefined, stub.fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: false });
    expect(stub.calls).toHaveLength(0);
  });

  test("402 is quota, 429 is throttled", async () => {
    const run = async (status: number) => createExa(() => KEY, stubFetch(() => new Response("x", { status })).fetchImpl).search(REQUEST, signal);
    expect(await run(402)).toMatchObject({ type: "quota" });
    expect(await run(429)).toMatchObject({ type: "throttled" });
  });

  test("metadata: semantic only, specialist for similar", () => {
    expect(createExa(() => KEY)).toMatchObject({ id: "exa", specialties: ["similar"], general: true, semanticOnly: true, budget: { type: "monthly" } });
  });
});
