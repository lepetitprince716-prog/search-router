import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { createSemanticScholar, parseSemanticScholarResults, semanticScholarUrl } from "./semantic-scholar.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const REPLY = {
  total: 2,
  data: [
    { paperId: "a", title: "Paper A", year: 2024, url: "https://www.semanticscholar.org/paper/a", abstract: "About A.", publicationDate: "2024-03-04" },
    { paperId: "b", title: "Paper B", year: 2020, url: "https://www.semanticscholar.org/paper/b", abstract: null, publicationDate: null },
  ],
};

describe("semantic-scholar", () => {
  test("url strips quotes and sets the date floor", () => {
    const url = new URL(semanticScholarUrl({ ...REQUEST, query: 'the "tail" paper', after: "2025-01-01", maxResults: 5 }));
    expect(url.origin + url.pathname).toBe("https://api.semanticscholar.org/graph/v1/paper/search");
    expect(url.searchParams.get("query")).toBe("the tail paper");
    expect(url.searchParams.get("limit")).toBe("10");
    expect(url.searchParams.get("fields")).toBe("title,year,url,abstract,publicationDate");
    expect(url.searchParams.get("publicationDateOrYear")).toBe("2025-01-01:");
  });

  test("parses data; a missing `data` is empty only when total is 0", () => {
    expect(parseSemanticScholarResults(REPLY, null)).toEqual([
      { title: "Paper A", url: "https://www.semanticscholar.org/paper/a", snippet: "About A.", date: "2024-03-04" },
      { title: "Paper B", url: "https://www.semanticscholar.org/paper/b", snippet: null, date: null },
    ]);
    expect(parseSemanticScholarResults({ total: 0 }, null)).toEqual([]);
    expect(parseSemanticScholarResults({ foo: 1 }, null)).toBeNull();
    expect(parseSemanticScholarResults({ data: "x" }, null)).toBeNull();
    expect(parseSemanticScholarResults(null, null)).toBeNull();
  });

  test("search shapes; the shared-pool 429 is throttled", async () => {
    const out = await createSemanticScholar(undefined, stubFetch(() => json(REPLY)).fetchImpl).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "semantic-scholar", snippet: "About A." }, { snippet: "" }] });
    expect(await createSemanticScholar(undefined, stubFetch(() => json({ total: 0, data: [] })).fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
    const throttled = stubFetch(() => json({ message: "Too Many Requests. Please wait and try again." }, { status: 429 }));
    expect(await createSemanticScholar(undefined, throttled.fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "throttled", retryAfterMs: null });
    expect(createSemanticScholar()).toMatchObject({ id: "semantic-scholar", specialties: ["paper"], general: false });
  });
});

const KEY = "test-key-000";

describe("semantic-scholar key", () => {
  test("the key is the x-api-key header, only when set, and read on every call", async () => {
    let key: string | undefined;
    const stub = stubFetch(() => json(REPLY));
    const backend = createSemanticScholar(() => key, stub.fetchImpl);
    await backend.search(REQUEST, signal);
    key = KEY;
    await backend.search(REQUEST, signal);
    key = "";
    await backend.search(REQUEST, signal);
    expect(stub.calls.map((c) => c.headers["x-api-key"])).toEqual([undefined, KEY, undefined]);
    expect(stub.calls.every((c) => !c.url.includes(KEY) && c.headers.authorization === undefined)).toBe(true);
  });

  test("the query is encoded and the budget stays unmetered with or without a key", async () => {
    const stub = stubFetch(() => json(REPLY));
    await createSemanticScholar(() => KEY, stub.fetchImpl).search({ ...REQUEST, query: "a&b=c d" }, signal);
    expect(new URL(stub.calls[0]!.url).searchParams.get("query")).toBe("a&b=c d");
    expect(createSemanticScholar(() => KEY).budget).toEqual({ type: "unmetered" });
    expect(createSemanticScholar().budget).toEqual({ type: "unmetered" });
  });
});

describe("semantic-scholar errors", () => {
  const run = (response: Response) => createSemanticScholar(() => KEY, stubFetch(() => response).fetchImpl).search(REQUEST, signal);

  test("statuses follow the generic rules", async () => {
    expect(await run(json({}, { status: 429, headers: { "retry-after": "2" } }))).toMatchObject({ type: "throttled", retryAfterMs: 2000 });
    expect(await run(json({ error: "Invalid API key" }, { status: 403 }))).toMatchObject({ type: "failed", transient: false });
    expect(await run(json({ error: "bad" }, { status: 400 }))).toMatchObject({ type: "rejected" });
    expect(await run(json({}, { status: 404 }))).toMatchObject({ type: "rejected" });
    expect(await run(json({}, { status: 504 }))).toMatchObject({ type: "failed", transient: true });
  });

  test("a network error and malformed bodies are failures, not exceptions", async () => {
    const broken = createSemanticScholar(undefined, (async () => {
      throw new Error("connection reset");
    }) as unknown as typeof fetch);
    expect(await broken.search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
    expect(await run(new Response("<html>", { status: 200 }))).toMatchObject({ type: "failed", transient: true });
    expect(await run(json({ data: "no" }))).toMatchObject({ type: "failed", transient: true });
    expect(await run(json({ data: [null, 5, "x", []] }))).toEqual({ type: "empty" });
  });
});
