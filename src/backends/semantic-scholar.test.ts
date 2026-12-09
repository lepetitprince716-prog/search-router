import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { loadFixture, replay } from "./fixtures/fixture.ts";
import { request } from "./fixtures/subjects.ts";
import { createSemanticScholar, parseSemanticScholarResults, semanticScholarUrl } from "./semantic-scholar.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const RECORDED = loadFixture(import.meta.dir, "semantic-scholar", "search");
const THROTTLED = loadFixture(import.meta.dir, "semantic-scholar", "throttled");
const REAL = (RECORDED.exchanges[0]!.response.body as { json: unknown }).json;
const PAPER = "https://www.semanticscholar.org/paper/";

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
    const raw = parseSemanticScholarResults(REAL, null)!;
    expect(raw).toHaveLength(10);
    expect(raw[0]).toMatchObject({ title: "Attention is All you Need", url: `${PAPER}204e3073870fae3d05bcbc2f6a8e263d9b72e776`, date: "2017-06-12" });
    expect(raw[0]!.snippet).toStartWith("The dominant sequence transduction models are based on complex recurrent or convolutional neural networks");
    // a paper the service has neither an abstract nor a publication date for
    expect(raw[5]).toEqual({
      title: "[CLS] Attention is All You Need for Training-Free Visual Token Pruning: Make VLM Inference Faster",
      url: `${PAPER}b02159650df9813f25db4afd4f094e53bccd526c`,
      snippet: null,
      date: null,
    });
    // an abstract missing but a date present
    expect(raw[9]).toMatchObject({ title: "Wavelet Attention is all you need in multimodal medical image fusion", snippet: null, date: "2025-09-01" });
    expect(parseSemanticScholarResults(REAL, "semanticscholar.org")).toHaveLength(10);
    expect(parseSemanticScholarResults(REAL, "example.com")).toEqual([]);

    // guessed (not recorded): the one attempt at an empty search was answered 429; the adapter reads `total: 0` without `data` as empty
    expect(parseSemanticScholarResults({ total: 0 }, null)).toEqual([]);
    // synthetic: shapes that are not a result
    expect(parseSemanticScholarResults({ foo: 1 }, null)).toBeNull();
    expect(parseSemanticScholarResults({ data: "x" }, null)).toBeNull();
    expect(parseSemanticScholarResults(null, null)).toBeNull();
  });

  test("search shapes; the shared-pool 429 is throttled", async () => {
    const ok = replay(RECORDED);
    const out = await createSemanticScholar(undefined, ok.fetchImpl).search(request(RECORDED.input), signal);
    expect(ok.calls.map((c) => c.url)).toEqual([RECORDED.exchanges[0]!.request.url]);
    expect(ok.calls[0]!.headers["x-api-key"]).toBeUndefined();
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    expect(out.hits.map((h) => [h.title, h.date, h.backend])).toEqual([
      ["Attention is All you Need", "2017-06-12", "semantic-scholar"],
      ["Attention Is All You Need In Speech Separation", "2020-10-25", "semantic-scholar"],
      ["Tensor Product Attention Is All You Need", "2025-01-11", "semantic-scholar"],
      ["Channel Attention Is All You Need for Video Frame Interpolation", "2020-04-03", "semantic-scholar"],
      ["Attention Is All You Need for KV Cache in Diffusion LLMs", "2025-10-16", "semantic-scholar"],
    ]);
    expect(out.hits[0]!.url).toBe(`${PAPER}204e3073870fae3d05bcbc2f6a8e263d9b72e776`);

    // the sixth paper has no abstract and no date: an empty snippet and no date, not a dropped hit
    const wide = await createSemanticScholar(undefined, replay(RECORDED).fetchImpl).search({ ...request(RECORDED.input), maxResults: 10 }, signal);
    if (wide.type !== "hits") throw new Error(`expected hits, got ${wide.type}`);
    expect(wide.hits).toHaveLength(10);
    expect(wide.hits[5]).toMatchObject({ title: "[CLS] Attention is All You Need for Training-Free Visual Token Pruning: Make VLM Inference Faster", snippet: "", date: null });

    // guessed (not recorded): an empty search answers total 0 (the one attempt at recording it was answered 429)
    expect(await createSemanticScholar(undefined, stubFetch(() => json({ total: 0, data: [] })).fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
    const throttled = replay(THROTTLED);
    expect(await createSemanticScholar(undefined, throttled.fetchImpl).search(request(THROTTLED.input), signal)).toMatchObject({ type: "throttled", retryAfterMs: null });
    expect(THROTTLED.exchanges[0]!.response.status).toBe(429);
    expect(THROTTLED.exchanges[0]!.response.headers["retry-after"]).toBeUndefined();
    expect(createSemanticScholar()).toMatchObject({ id: "semantic-scholar", specialties: ["paper"], general: false });
  });
});

const KEY = "test-key-000";

// guessed (not recorded): a keyed request is answered with the body shape of the keyless one
// (https://api.semanticscholar.org/api-docs/graph); no key was used to record, so these tests only look at the request
describe("semantic-scholar key", () => {
  test("the key is the x-api-key header, only when set, and read on every call", async () => {
    let key: string | undefined;
    const stub = stubFetch(() => json(REAL));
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
    const stub = stubFetch(() => json(REAL));
    await createSemanticScholar(() => KEY, stub.fetchImpl).search({ ...REQUEST, query: "a&b=c d" }, signal);
    expect(new URL(stub.calls[0]!.url).searchParams.get("query")).toBe("a&b=c d");
    expect(createSemanticScholar(() => KEY).budget).toEqual({ type: "unmetered" });
    expect(createSemanticScholar().budget).toEqual({ type: "unmetered" });
  });
});

describe("semantic-scholar errors", () => {
  const run = (response: Response) => createSemanticScholar(() => KEY, stubFetch(() => response).fetchImpl).search(REQUEST, signal);

  // guessed (not recorded): only the keyless 429 was recorded; these statuses and bodies follow the generic rules in http.ts
  test("statuses follow the generic rules", async () => {
    expect(await run(json({}, { status: 429, headers: { "retry-after": "2" } }))).toMatchObject({ type: "throttled", retryAfterMs: 2000 });
    expect(await run(json({ error: "Invalid API key" }, { status: 403 }))).toMatchObject({ type: "failed", transient: false });
    expect(await run(json({ error: "bad" }, { status: 400 }))).toMatchObject({ type: "rejected" });
    expect(await run(json({}, { status: 404 }))).toMatchObject({ type: "rejected" });
    expect(await run(json({}, { status: 504 }))).toMatchObject({ type: "failed", transient: true });
  });

  // synthetic: a connection that resets, and bodies that are not a result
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
