import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { nextUtcMidnight } from "../ledger/budget.ts";
import { classifyHttp } from "./mcp.ts";
import { loadFixture, replay } from "./fixtures/fixture.ts";
import { request } from "./fixtures/subjects.ts";
import { abstractText, createOpenAlex, openAlexFailure, openAlexUrl, parseOpenAlexResults } from "./openalex.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const RECORDED = loadFixture(import.meta.dir, "openalex", "search");
const NONE = loadFixture(import.meta.dir, "openalex", "no-results");
const REAL = (RECORDED.exchanges[0]!.response.body as { json: { results: { abstract_inverted_index: unknown }[]; meta: { cost_usd: number } } }).json;
const DOI = "https://doi.org/10.48550/arxiv.1706.03762";

// synthetic: works without a DOI, without a date, without a location, and an inverted index with a repeated word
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
    const first = abstractText(REAL.results[0]!.abstract_inverted_index);
    expect(first).toStartWith("The dominant sequence transduction models are based on complex recurrent or convolutional neural networks in an encoder-decoder configuration");
    expect(first).toEndWith("constituency parsing both with large and limited training data.");
    expect(first.split(" ")).toHaveLength(166);
    expect(abstractText(REAL.results[9]!.abstract_inverted_index)).toBe("Uji penautan arXiv otomatis.");
    // a work the service sends no index for
    expect(REAL.results[8]!.abstract_inverted_index).toBeNull();
    expect(abstractText(REAL.results[8]!.abstract_inverted_index)).toBe("");
    // synthetic: a word at two positions, and indexes that are not one
    expect(abstractText(WORKS.results[0]!.abstract_inverted_index)).toBe("Retrieval augmented generation is generation useful");
    expect(abstractText(null)).toBe("");
    expect(abstractText({ a: "x", b: [-1, 1.5] })).toBe("");
  });

  test("prefers the DOI, then the landing page, then the OpenAlex id", () => {
    const real = parseOpenAlexResults(REAL, null)!;
    expect(real).toHaveLength(10);
    expect(real[0]).toMatchObject({ title: "Attention Is All You Need", url: DOI, date: "2017-06-12" });
    expect(real.every((r) => String(r.url).startsWith("https://doi.org/10."))).toBe(true);
    // the DOI wins over a landing page on another host
    expect(parseOpenAlexResults(REAL, "doi.org")).toHaveLength(10);
    expect(parseOpenAlexResults(REAL, "example.com")).toEqual([]);

    const raw = parseOpenAlexResults(WORKS, null)!;
    expect(raw.map((r) => r.url)).toEqual(["https://doi.org/10.1/abc", "https://journal.test/b", "https://openalex.org/W3"]);
    expect(parseOpenAlexResults({}, null)).toBeNull();
    expect(parseOpenAlexResults(WORKS, "journal.test")?.map((r) => r.url)).toEqual(["https://journal.test/a", "https://journal.test/b"]);
  });

  test("search shapes", async () => {
    const ok = replay(RECORDED);
    const out = await createOpenAlex(undefined, ok.fetchImpl).search(request(RECORDED.input), signal);
    expect(ok.calls.map((c) => c.url)).toEqual([RECORDED.exchanges[0]!.request.url]);
    expect(new URL(ok.calls[0]!.url).searchParams.has("api_key")).toBe(false);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    expect(out.hits.map((h) => [h.title, h.url, h.date, h.backend])).toEqual([
      ["Attention Is All You Need", DOI, "2017-06-12", "openalex"],
      ["Attention Is All You Need In Speech Separation", "https://doi.org/10.1109/icassp39728.2021.9413901", "2021-05-13", "openalex"],
      ["Channel Attention Is All You Need for Video Frame Interpolation", "https://doi.org/10.1609/aaai.v34i07.6693", "2020-04-03", "openalex"],
      ["Attention Is All You Need", "https://doi.org/10.1201/9781003561460-19", "2025-10-31", "openalex"],
      ["Attention is all you need: utilizing attention in AI-enabled drug discovery", "https://doi.org/10.1093/bib/bbad467", "2023-11-22", "openalex"],
    ]);
    expect(out.hits[0]!.snippet).toStartWith("The dominant sequence transduction models are based on complex recurrent or convolutional neural networks");

    const none = replay(NONE);
    expect(await createOpenAlex(undefined, none.fetchImpl).search(request(NONE.input), signal)).toEqual({ type: "empty" });
    expect(none.calls.map((c) => c.url)).toEqual([NONE.exchanges[0]!.request.url]);
    // guessed (not recorded): https://help.openalex.org/guides/authentication (a 429 without a reason); none was seen while recording
    expect(await createOpenAlex(undefined, stubFetch(() => new Response("{}", { status: 429 })).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "throttled" });
    expect(createOpenAlex()).toMatchObject({ id: "openalex", specialties: ["paper"], general: false });
  });

  test("a publisher filter returns papers with DOIs using their matching landing URLs", async () => {
    // the paper has a DOI (https://doi.org/10.48550/arxiv.2104.04692) and a landing page on arxiv.org: the landing page is what matches
    const recorded = await createOpenAlex(undefined, replay(RECORDED).fetchImpl).search({ ...request(RECORDED.input), site: "arxiv.org" }, signal);
    expect(recorded.type === "hits" ? recorded.hits.map((hit) => [hit.title, hit.url]) : recorded).toEqual([["Not All Attention Is All You Need", "http://arxiv.org/abs/2104.04692"]]);
    const neurips = await createOpenAlex(undefined, replay(RECORDED).fetchImpl).search({ ...request(RECORDED.input), site: "proceedings.neurips.cc" }, signal);
    expect(neurips.type === "hits" ? neurips.hits.map((hit) => hit.url) : neurips).toEqual([
      "https://proceedings.neurips.cc/paper_files/paper/2017/hash/3f5ee243547dee91fbd053c1c4a845aa-Abstract.html",
    ]);

    // synthetic: a work with a DOI and a landing page on the asked host, and one without a DOI
    const backend = createOpenAlex(undefined, stubFetch(() => json(WORKS)).fetchImpl);
    const out = await backend.search({ ...REQUEST, site: "journal.test" }, signal);
    expect(out.type === "hits" ? out.hits.map((hit) => hit.url) : out).toEqual([
      "https://journal.test/a",
      "https://journal.test/b",
    ]);
    expect(parseOpenAlexResults(WORKS, "doi.org")?.map((hit) => hit.url)).toEqual(["https://doi.org/10.1/abc"]);
  });
});

const KEY = "test-key-000";

function tooMany(body: unknown, headers: Record<string, string> = {}): Response {
  return json(body, { status: 429, headers });
}

// guessed (not recorded): a keyed request is answered with the body shape of the keyless one
// (https://help.openalex.org/guides/authentication); no key was used to record, so these tests only look at the request
describe("openalex key and budget", () => {
  test("the key is the api_key parameter, and only when set; it is read on every call", async () => {
    let key: string | undefined;
    const stub = stubFetch(() => json(REAL));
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
    // recorded: a search costs `meta.cost_usd` of the $0.10 daily budget a keyless address shares
    expect(Math.round(0.1 / REAL.meta.cost_usd)).toBe(100);
    let key: string | undefined;
    const backend = createOpenAlex(() => key);
    expect(backend.budget).toEqual({ type: "daily", limit: 100 });
    key = KEY;
    expect(backend.budget).toEqual({ type: "daily", limit: 1000 });
    key = "";
    expect(backend.budget).toEqual({ type: "daily", limit: 100 });
  });
});

// guessed (not recorded): https://help.openalex.org/guides/authentication (a 429 carries a `reason`); no 429 was seen while recording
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

  test("a per-second reason also bounds large Retry-After headers", async () => {
    expect(await run(tooMany({ reason: "requests_per_second" }, { "retry-after": "9".repeat(400) }))).toMatchObject({
      type: "throttled",
      retryAfterMs: 31 * 86_400_000,
    });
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

  // synthetic: a connection that resets, and bodies that are not a result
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
