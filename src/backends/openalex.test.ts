import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { nextUtcMidnight } from "../ledger/budget.ts";
import { classifyHttp } from "./mcp.ts";
import { abstractText, createOpenAlex, openAlexFailure, openAlexUrl, parseOpenAlexResults } from "./openalex.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const WORKS = {
  results: [
    {
      id: "https://openalex.org/W1",
      doi: "https://doi.org/10.1/abc",
      display_name: "A Survey",
      publication_date: "2024-05-06",
      primary_location: { landing_page_url: "https://journal.test/a" },
      abstract_inverted_index: { Retrieval: [0], augmented: [1], generation: [2, 4], is: [3], useful: [5] },
    },
    { id: "https://openalex.org/W2", doi: null, display_name: "No DOI", publication_date: null, primary_location: { landing_page_url: "https://journal.test/b" }, abstract_inverted_index: null },
    { id: "https://openalex.org/W3", doi: null, display_name: "Only id", primary_location: null },
  ],
};

describe("openalex", () => {
  test("url", () => {
    const url = new URL(openAlexUrl({ ...REQUEST, query: "rag survey", after: "2025-01-01", maxResults: 4 }));
    expect(url.origin + url.pathname).toBe("https://api.openalex.org/works");
    expect(url.searchParams.get("search")).toBe("rag survey");
    expect(url.searchParams.get("per-page")).toBe("8");
    expect(url.searchParams.get("filter")).toBe("from_publication_date:2025-01-01");
    expect(new URL(openAlexUrl(REQUEST)).searchParams.has("filter")).toBe(false);
  });

  test("rebuilds an abstract from the inverted index", () => {
    expect(abstractText(WORKS.results[0]!.abstract_inverted_index)).toBe("Retrieval augmented generation is generation useful");
    expect(abstractText(null)).toBe("");
    expect(abstractText({ a: "x", b: [-1, 1.5] })).toBe("");
  });

  test("prefers the DOI, then the landing page, then the OpenAlex id", () => {
    const raw = parseOpenAlexResults(WORKS, null)!;
    expect(raw.map((r) => r.url)).toEqual(["https://doi.org/10.1/abc", "https://journal.test/b", "https://openalex.org/W3"]);
    expect(parseOpenAlexResults({}, null)).toBeNull();
    expect(parseOpenAlexResults(WORKS, "journal.test")).toHaveLength(1);
  });

  test("search shapes", async () => {
    const stub = stubFetch(() => json(WORKS));
    const out = await createOpenAlex(undefined, stub.fetchImpl).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "openalex", title: "A Survey", date: "2024-05-06" }, {}, {}] });
    expect(await createOpenAlex(undefined, stubFetch(() => json({ results: [] })).fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
    expect(await createOpenAlex(undefined, stubFetch(() => new Response("{}", { status: 429 })).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "throttled" });
    expect(createOpenAlex()).toMatchObject({ id: "openalex", specialties: ["paper"], general: false });
  });
});

const KEY = "test-key-000";

function tooMany(body: unknown, headers: Record<string, string> = {}): Response {
  return json(body, { status: 429, headers });
}

describe("openalex key and budget", () => {
  test("the key is the api_key parameter, and only when set; it is read on every call", async () => {
    let key: string | undefined;
    const stub = stubFetch(() => json(WORKS));
    const backend = createOpenAlex(() => key, stub.fetchImpl);
    await backend.search(REQUEST, signal);
    key = KEY;
    await backend.search(REQUEST, signal);
    key = "";
    await backend.search(REQUEST, signal);
    expect(stub.calls.map((c) => new URL(c.url).searchParams.get("api_key"))).toEqual([null, KEY, null]);
    expect(stub.calls.every((c) => c.headers.authorization === undefined)).toBe(true);
  });

  test("the key is encoded in the query string", () => {
    expect(new URL(openAlexUrl(REQUEST, "a&b=c d")).searchParams.get("api_key")).toBe("a&b=c d");
  });

  test("the budget is daily 100 without a key and 1,000 with one", () => {
    let key: string | undefined;
    const backend = createOpenAlex(() => key);
    expect(backend.budget).toEqual({ type: "daily", limit: 100 });
    key = KEY;
    expect(backend.budget).toEqual({ type: "daily", limit: 1000 });
    key = "";
    expect(backend.budget).toEqual({ type: "daily", limit: 100 });
  });
});

describe("openalex errors", () => {
  const run = (response: Response) => createOpenAlex(undefined, stubFetch(() => response).fetchImpl).search(REQUEST, signal);

  test("daily_budget is quota until the next 00:00 UTC", async () => {
    const before = Date.now();
    const out = await run(tooMany({ error: "Rate limit exceeded", message: "daily budget used", reason: "daily_budget" }));
    const after = Date.now();
    expect(out.type).toBe("quota");
    const resumeAt = (out as { resumeAt: number }).resumeAt;
    expect([nextUtcMidnight(before), nextUtcMidnight(after)]).toContain(resumeAt);
  });

  test("the per-second reasons are throttled, with Retry-After in milliseconds when sent", async () => {
    for (const reason of ["requests_per_second", "broad_boolean_query", "wide_or_filter", "semantic_search"]) {
      expect(await run(tooMany({ reason, perSecondLimit: 10 }, { "retry-after": "1" }))).toMatchObject({ type: "throttled", retryAfterMs: 1000 });
    }
    expect(await run(tooMany({ reason: "requests_per_second" }))).toMatchObject({ type: "throttled", retryAfterMs: null });
  });

  test("a 429 whose body says nothing is throttled", async () => {
    expect(await run(tooMany("not json"))).toMatchObject({ type: "throttled" });
    expect(await run(tooMany([]))).toMatchObject({ type: "throttled" });
    expect(await run(tooMany({ reason: 7 }))).toMatchObject({ type: "throttled" });
  });

  test("a reason on a status other than 429 changes nothing", () => {
    const reply = { type: "reply" as const, status: 503, headers: new Headers(), text: JSON.stringify({ reason: "daily_budget" }) };
    expect(openAlexFailure(reply)).toEqual(classifyHttp(reply));
    expect(openAlexFailure(reply).type).toBe("failed");
  });

  test("the other statuses follow the generic rules", async () => {
    expect(await run(json({ error: "key_not_activated" }, { status: 403 }))).toMatchObject({ type: "failed", transient: false });
    expect(await run(json({}, { status: 400 }))).toMatchObject({ type: "rejected" });
    expect(await run(json({}, { status: 404 }))).toMatchObject({ type: "rejected" });
    expect(await run(json({}, { status: 503 }))).toMatchObject({ type: "failed", transient: true });
  });

  test("a network error and a bad body are failures, not exceptions", async () => {
    const broken = createOpenAlex(undefined, (async () => {
      throw new Error("connection reset");
    }) as unknown as typeof fetch);
    expect(await broken.search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
    expect(await run(new Response("<html>", { status: 200 }))).toMatchObject({ type: "failed", transient: true });
    expect(await run(json({ results: "no" }))).toMatchObject({ type: "failed", transient: true });
    expect(await run(json({ results: [null, 5, "x"] }))).toEqual({ type: "empty" });
  });
});
