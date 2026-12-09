import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { ALL_KINDS, chineseQuery } from "./chinese.ts";
import { bochaBody, bochaBodyFailure, createBocha, parseBochaResults } from "./bocha.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const KEY = "sk-test-key-000";

// guessed (not recorded): shaped after the sample of https://docs.bocha.cn/api/web-search (2026-11-29); the service is paid after a trial pack, so no live answer is stored.
const SAMPLE = {
  code: 200,
  log_id: "0000000000000001",
  msg: null,
  data: {
    _type: "SearchResponse",
    queryContext: { originalQuery: "阿里巴巴2024年的esg报告" },
    webPages: {
      webSearchUrl: "",
      totalEstimatedMatches: 8912,
      value: [
        {
          id: null,
          name: "阿里巴巴发布2024年ESG报告",
          url: "https://www.news.example.cn/esg/2024",
          displayUrl: "https://www.news.example.cn/esg/2024",
          snippet: "阿里巴巴集团发布了2024财年环境、社会和治理报告。",
          siteName: "示例新闻",
          siteIcon: "https://th.example.cn/icon.png",
          datePublished: "2024-07-22T00:00:00+08:00",
          dateLastCrawled: "2024-07-22T00:00:00Z",
          cachedPageUrl: null,
          language: null,
          isFamilyFriendly: null,
          isNavigational: null,
        },
        { id: null, name: "Second", url: "https://b.example.cn/2", snippet: "A snippet", datePublished: null },
      ],
      someResultsRemoved: true,
    },
    images: { id: null, readLink: null, webSearchUrl: null, value: [] },
    videos: null,
  },
};

const search = (response: Response, req = REQUEST) => createBocha(() => KEY, stubFetch(() => response).fetchImpl).search(req, signal);

describe("bocha request", () => {
  test("POSTs JSON with the key as a bearer token and maps the sample", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    const out = await createBocha(() => KEY, stub.fetchImpl).search({ ...REQUEST, query: "阿里巴巴2024年的esg报告", maxResults: 5 }, signal);
    expect(out).toEqual({
      type: "hits",
      hits: [
        { title: "阿里巴巴发布2024年ESG报告", url: "https://www.news.example.cn/esg/2024", snippet: "阿里巴巴集团发布了2024财年环境、社会和治理报告。", date: "2024-07-22", backend: "bocha" },
        { title: "Second", url: "https://b.example.cn/2", snippet: "A snippet", date: null, backend: "bocha" },
      ],
    });
    const call = stub.calls[0]!;
    expect(call).toMatchObject({ url: "https://api.bocha.cn/v1/web-search", method: "POST" });
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.headers["content-type"]).toBe("application/json");
    expect(call.body).toEqual({ query: "阿里巴巴2024年的esg报告", count: 10 });
  });

  test("the query travels as JSON, so quotes, ampersands and CJK arrive intact", () => {
    const body = bochaBody({ ...REQUEST, query: '"a&b=c" 搜索 \\ \n x' });
    expect(JSON.parse(JSON.stringify(body))).toEqual(body);
    expect(body.query).toBe('"a&b=c" 搜索 \\ x');
  });

  test("count is twice the wanted number, at most 50", () => {
    expect([1, 8, 20, 40].map((maxResults) => bochaBody({ ...REQUEST, maxResults }).count)).toEqual([2, 16, 40, 50]);
  });

  test("site goes to include and after to a freshness date range; neither adds nothing", () => {
    const now = Date.UTC(2026, 10, 29, 12);
    expect(bochaBody({ ...REQUEST, site: "zhihu.com" }, now)).toEqual({ query: "q", count: 16, include: "zhihu.com" });
    expect(bochaBody({ ...REQUEST, after: "2026-01-01" }, now)).toEqual({ query: "q", count: 16, freshness: "2026-01-01..2026-11-30" });
    expect(bochaBody({ ...REQUEST, site: "a.cn", after: "2026-01-01" }, now)).toMatchObject({ include: "a.cn", freshness: "2026-01-01..2026-11-30" });
    expect(bochaBody(REQUEST, now)).toEqual({ query: "q", count: 16 });
  });
});

describe("bocha key", () => {
  test("it is enabled only with a key, read on every call", () => {
    let key: string | undefined;
    const backend = createBocha(() => key, stubFetch(() => json(SAMPLE)).fetchImpl);
    expect(backend.enabled()).toBe(false);
    key = "";
    expect(backend.enabled()).toBe(false);
    key = KEY;
    expect(backend.enabled()).toBe(true);
  });

  test("a call without a key fails for good and sends nothing", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    expect(await createBocha(() => undefined, stub.fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: false });
    expect(stub.calls).toHaveLength(0);
  });

  test("the key goes into the header only, never the URL or body", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    await createBocha(() => KEY, stub.fetchImpl).search(REQUEST, signal);
    expect(stub.calls[0]!.url).not.toContain(KEY);
    expect(JSON.stringify(stub.calls[0]!.body)).not.toContain(KEY);
  });
});

describe("bocha declaration", () => {
  test("a paid Chinese-query specialist for every kind", () => {
    const backend = createBocha(() => KEY);
    expect(backend).toMatchObject({ id: "bocha", family: "bocha", general: false, semanticOnly: false, quality: null, budget: { type: "paid", usdPerCall: 0.005 } });
    expect(backend.specialties).toEqual(ALL_KINDS);
    expect(backend.fit).toBe(chineseQuery);
    expect(backend.costOf(REQUEST)).toBe(1);
  });
});

describe("bocha results", () => {
  test("a missing or null webPages or value is empty, as is an empty list", async () => {
    // guessed (not recorded): a success with an empty `value` list in the documented shape. synthetic: bodies whose `webPages` or `data` is null or missing.
    expect(await search(json({ code: 200, data: { webPages: null } }))).toEqual({ type: "empty" });
    expect(await search(json({ code: 200, data: {} }))).toEqual({ type: "empty" });
    expect(await search(json({ code: 200, data: { webPages: { value: [] } } }))).toEqual({ type: "empty" });
    expect(await search(json({ code: 200, data: { webPages: {} } }))).toEqual({ type: "empty" });
  });

  test("junk array elements and unusable URLs are dropped; the usable ones come through", async () => {
    // synthetic: junk elements and unusable URLs among the results, to see them dropped.
    const out = await search(json({ code: 200, data: { webPages: { value: [null, 5, "x", [1], { name: "no url" }, { name: "bad", url: "ftp://x" }, SAMPLE.data.webPages.value[1]] } } }));
    expect(out).toMatchObject({ type: "hits", hits: [{ url: "https://b.example.cn/2" }] });
    expect(parseBochaResults({ data: { webPages: { value: [null, 5, "x", [1]] } } }, 8)).toEqual([]);
  });

  test("the site filter is applied to what comes back", async () => {
    const out = await search(json(SAMPLE), { ...REQUEST, site: "b.example.cn" });
    expect(out).toMatchObject({ type: "hits", hits: [{ url: "https://b.example.cn/2" }] });
  });

  test("malformed bodies are transient failures, never exceptions", async () => {
    // synthetic: bodies that are not the documented shape, to see a transient failure and never a throw.
    for (const body of ["<html>", "[]", "null", "3", ""]) expect(await search(new Response(body))).toMatchObject({ type: "failed", transient: true });
    expect(await search(json({ code: 200 }))).toMatchObject({ type: "failed", transient: true });
    expect(await search(json({ code: 200, data: "no" }))).toMatchObject({ type: "failed", transient: true });
    expect(await search(json({ code: 200, data: [] }))).toMatchObject({ type: "failed", transient: true });
    expect(await search(json({ code: 200, data: { webPages: "no" } }))).toMatchObject({ type: "failed", transient: true });
    expect(await search(json({ code: 200, data: { webPages: { value: "no" } } }))).toMatchObject({ type: "failed", transient: true });
  });

  test("a network error is a transient failure", async () => {
    const broken = createBocha(() => KEY, (async () => {
      throw new Error("connection reset");
    }) as unknown as typeof fetch);
    expect(await broken.search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
  });
});

describe("bocha errors by HTTP status", () => {
  // guessed (not recorded): the error body {code, message, log_id} for the statuses of https://docs.bocha.cn/error-codes; a spent balance or a rate limit is not provoked on purpose, and the message and log id are placeholders.
  const status = (code: number, headers: Record<string, string> = {}) =>
    search(json({ code: String(code), message: "reason text", log_id: "0000000000000002" }, { status: code, headers }));

  test("401 is not transient", async () => {
    expect(await status(401)).toMatchObject({ type: "failed", transient: false });
  });

  test("403 (balance) is quota, resuming at Retry-After when sent", async () => {
    expect(await status(403)).toMatchObject({ type: "quota", resumeAt: null });
    const before = Date.now();
    const out = await status(403, { "retry-after": "3600" });
    expect(out).toMatchObject({ type: "quota" });
    expect((out as { resumeAt: number }).resumeAt).toBeGreaterThanOrEqual(before + 3_600_000);
  });

  test("429 is throttled, with Retry-After when sent", async () => {
    expect(await status(429)).toMatchObject({ type: "throttled", retryAfterMs: null });
    expect(await status(429, { "retry-after": "2" })).toMatchObject({ type: "throttled", retryAfterMs: 2000 });
  });

  test("400 and 404 are rejected, 500 and 503 are transient", async () => {
    expect(await status(400)).toMatchObject({ type: "rejected" });
    expect(await status(404)).toMatchObject({ type: "rejected" });
    expect(await status(500)).toMatchObject({ type: "failed", transient: true });
    expect(await status(503)).toMatchObject({ type: "failed", transient: true });
  });
});

describe("bocha error code in the body of an HTTP 200", () => {
  test("the code is the status the service would have sent", async () => {
    // synthetic: an error code inside an HTTP 200 body that still carries data; the service documents errors as HTTP statuses (https://docs.bocha.cn/error-codes).
    const ok = (code: unknown) => search(json({ code, message: "m", log_id: "x", data: SAMPLE.data }));
    expect(await ok(403)).toMatchObject({ type: "quota" });
    expect(await ok("429")).toMatchObject({ type: "throttled" });
    expect(await ok(401)).toMatchObject({ type: "failed", transient: false });
    expect(await ok("400")).toMatchObject({ type: "rejected" });
    expect(await ok(500)).toMatchObject({ type: "failed", transient: true });
    expect(await ok(1234)).toMatchObject({ type: "failed", transient: true });
  });

  test("200, a missing code and a non-numeric code are not errors", () => {
    // synthetic: success, missing and non-numeric codes. The "not enough money" wording is the one the adapter's notes take from https://docs.bocha.cn/error-codes.
    for (const code of [200, "200", undefined, null, "", "abc", {}, true]) expect(bochaBodyFailure({ code })).toBeNull();
    expect(bochaBodyFailure({ code: 403, msg: "not enough money" })).toMatchObject({ type: "quota", detail: "Bocha 403: not enough money" });
  });
});
