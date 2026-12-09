import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { ALL_KINDS, chineseQuery } from "./chinese.ts";
import { createBaidu, fitQuery, parseQianfanResults, qianfanBody, qianfanCodeFailure } from "./baidu.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const KEY = "bce-v3/test-key-000";

// guessed (not recorded): shaped after the success sample of https://cloud.baidu.com/doc/qianfan-api/s/Wmbq4z7e5 (2026-11-29): `content`
// without `snippet`, a date with a time, `web_anchor`, no `website`. A key needs a mainland China phone number, so no live answer is stored.
const SAMPLE = {
  request_id: "00000000-0000-0000-0000-000000000001",
  references: [
    {
      id: 1,
      title: "河北天气预报",
      url: "https://www.weather.example.cn/html/weather/101031600.shtml",
      web_anchor: "河北天气预报",
      content: "河北天气预报，今日多云。",
      date: "2025-04-27 18:02:00",
      type: "web",
      icon: null,
      image: null,
      video: null,
    },
    { id: 2, title: "Second", url: "https://b.example.cn/2", snippet: "A snippet", content: "The content", date: null, type: "web", website: "b.example.cn" },
  ],
};

const search = (response: Response, req = REQUEST) => createBaidu(() => KEY, stubFetch(() => response).fetchImpl).search(req, signal);

describe("baidu request", () => {
  test("POSTs JSON with the key as a bearer token and maps the sample, falling back to content for the snippet", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    const out = await createBaidu(() => KEY, stub.fetchImpl).search({ ...REQUEST, query: "河北 天气", maxResults: 5 }, signal);
    expect(out).toEqual({
      type: "hits",
      hits: [
        { title: "河北天气预报", url: "https://www.weather.example.cn/html/weather/101031600.shtml", snippet: "河北天气预报，今日多云。", date: "2025-04-27", backend: "baidu" },
        { title: "Second", url: "https://b.example.cn/2", snippet: "A snippet", date: null, backend: "baidu" },
      ],
    });
    const call = stub.calls[0]!;
    expect(call).toMatchObject({ url: "https://qianfan.baidubce.com/v2/ai_search/web_search", method: "POST" });
    expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(call.headers["content-type"]).toBe("application/json");
    expect(call.body).toEqual({
      messages: [{ role: "user", content: "河北 天气" }],
      resource_type_filter: [{ type: "web", top_k: 10 }],
    });
  });

  test("the query travels as JSON, so quotes, ampersands and CJK arrive intact", () => {
    const query = '"a&b=c" 搜索 \\ \n x';
    const body = qianfanBody({ ...REQUEST, query });
    expect(JSON.parse(JSON.stringify(body))).toEqual(body);
    expect((body.messages as { content: string }[])[0]!.content).toBe('"a&b=c" 搜索 \\ x');
  });

  test("top_k is twice the wanted count, at most 50", () => {
    const topK = (maxResults: number) => (qianfanBody({ ...REQUEST, maxResults }).resource_type_filter as { top_k: number }[])[0]!.top_k;
    expect([topK(1), topK(8), topK(20), topK(40)]).toEqual([2, 16, 40, 50]);
  });

  test("a query past 72 units is cut at a whole character, a CJK character counting 2", () => {
    expect(fitQuery("a".repeat(100))).toBe("a".repeat(72));
    expect(fitQuery("字".repeat(40))).toBe("字".repeat(36));
    expect(fitQuery(`${"字".repeat(35)}abcdef`)).toBe(`${"字".repeat(35)}ab`);
    expect(fitQuery("  短  查询 ")).toBe("短 查询");
    expect(fitQuery("😀".repeat(80)).length).toBeLessThanOrEqual(72 * 2);
  });

  test("site goes to search_filter.match.site, after to a closed page_time range; neither adds nothing", () => {
    const now = Date.UTC(2026, 10, 29, 12);
    expect(qianfanBody({ ...REQUEST, site: "baike.baidu.com" }, now).search_filter).toEqual({ match: { site: ["baike.baidu.com"] } });
    expect(qianfanBody({ ...REQUEST, after: "2026-01-01" }, now).search_filter).toEqual({ range: { page_time: { gte: "2026-01-01", lte: "2026-11-30" } } });
    expect(qianfanBody({ ...REQUEST, site: "a.cn", after: "2026-01-01" }, now).search_filter).toEqual({
      match: { site: ["a.cn"] },
      range: { page_time: { gte: "2026-01-01", lte: "2026-11-30" } },
    });
    expect("search_filter" in qianfanBody(REQUEST, now)).toBe(false);
  });
});

describe("baidu key", () => {
  test("it is enabled only with a key, read on every call", async () => {
    let key: string | undefined;
    const backend = createBaidu(() => key, stubFetch(() => json(SAMPLE)).fetchImpl);
    expect(backend.enabled()).toBe(false);
    key = "";
    expect(backend.enabled()).toBe(false);
    key = KEY;
    expect(backend.enabled()).toBe(true);
  });

  test("a call without a key fails for good and sends nothing", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    expect(await createBaidu(() => undefined, stub.fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: false });
    expect(stub.calls).toHaveLength(0);
  });

  test("the key goes into the header only, never the URL or body", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    await createBaidu(() => KEY, stub.fetchImpl).search(REQUEST, signal);
    expect(stub.calls[0]!.url).not.toContain(KEY);
    expect(JSON.stringify(stub.calls[0]!.body)).not.toContain(KEY);
  });
});

describe("baidu declaration", () => {
  test("a Chinese-query specialist for every kind, daily 50, never general", () => {
    const backend = createBaidu(() => KEY);
    expect(backend).toMatchObject({ id: "baidu", family: "baidu", general: false, semanticOnly: false, quality: null, budget: { type: "daily", limit: 50 } });
    expect(backend.specialties).toEqual(ALL_KINDS);
    expect(backend.fit).toBe(chineseQuery);
    expect(backend.costOf(REQUEST)).toBe(1);
  });
});

describe("baidu results", () => {
  test("no references, an empty list and only images are all empty", async () => {
    // guessed (not recorded): variants of the documented success shape (https://cloud.baidu.com/doc/qianfan-api/s/Wmbq4z7e5) with no `references`, an empty list, and only image and video entries.
    expect(await search(json({ request_id: "x" }))).toEqual({ type: "empty" });
    expect(await search(json({ request_id: "x", references: [] }))).toEqual({ type: "empty" });
    expect(await search(json({ references: [{ id: 1, title: "pic", url: "https://e.cn/p.png", type: "image" }, { id: 2, title: "v", url: "https://e.cn/v", type: "video" }] }))).toEqual({
      type: "empty",
    });
  });

  test("junk array elements and unusable URLs are dropped; the usable ones come through", async () => {
    // synthetic: junk elements and unusable URLs among the references, to see them dropped.
    const out = await search(json({ references: [null, 5, "x", [1], { title: "no url" }, { title: "bad", url: "javascript:1" }, SAMPLE.references[1]] }));
    expect(out).toMatchObject({ type: "hits", hits: [{ url: "https://b.example.cn/2" }] });
    expect(parseQianfanResults({ references: [null, 5, "x", [1]] }, 8)).toEqual([]);
  });

  test("an empty snippet falls back to content; neither gives an empty snippet", () => {
    // synthetic: a blank snippet beside content, and a reference with neither, to see the snippet fallback.
    const raw = parseQianfanResults(
      { references: [{ title: "a", url: "https://e.cn/a", snippet: "  ", content: "body" }, { title: "b", url: "https://e.cn/b" }] },
      8,
    );
    expect(raw!.map((r) => r.snippet)).toEqual(["body", undefined]);
  });

  test("the site filter is applied to what comes back", async () => {
    const out = await search(json(SAMPLE), { ...REQUEST, site: "b.example.cn" });
    expect(out).toMatchObject({ type: "hits", hits: [{ url: "https://b.example.cn/2" }] });
  });

  test("malformed bodies are transient failures, never exceptions", async () => {
    // synthetic: bodies that are not the documented shape, to see a transient failure and never a throw.
    for (const body of ["<html>", "[]", "null", "3", ""]) expect(await search(new Response(body))).toMatchObject({ type: "failed", transient: true });
    expect(await search(json({ references: "no" }))).toMatchObject({ type: "failed", transient: true });
    expect(await search(json({ references: { 0: 1 } }))).toMatchObject({ type: "failed", transient: true });
  });

  test("a network error is a transient failure", async () => {
    const broken = createBaidu(() => KEY, (async () => {
      throw new Error("connection reset");
    }) as unknown as typeof fetch);
    expect(await broken.search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
  });
});

describe("baidu errors in the body of an HTTP 200", () => {
  // guessed (not recorded): an error in the body of an HTTP 200, {requestId, code, message}, with codes of the gateway error table (https://cloud.baidu.com/doc/qianfan/s/Qmh4su56e); none is provoked on purpose, and the message is a placeholder.
  const ok = (code: unknown, message = "specific reason") => search(json({ requestId: "r", code, message }));

  test("InvalidArgument is rejected", async () => {
    expect(await ok("InvalidArgument")).toMatchObject({ type: "rejected" });
  });

  test("InternalError is a transient failure", async () => {
    expect(await ok("InternalError")).toMatchObject({ type: "failed", transient: true });
    expect(await ok(282000)).toMatchObject({ type: "failed", transient: true });
  });

  test("276003 and 276004 are not transient, as a number or a string", async () => {
    for (const code of [276003, "276003", 276004, "276004", 216003]) expect(await ok(code)).toMatchObject({ type: "failed", transient: false });
  });

  test("the rate-limit and allowance codes are read even on a 200", async () => {
    expect(await ok("RATE_LIMIT_SEARCH_QPS")).toMatchObject({ type: "throttled" });
    expect(await ok("QUOTA_USER_DAILY_FREE")).toMatchObject({ type: "quota", resumeAt: null });
  });

  test("the code wins over a results array in the same body", async () => {
    // synthetic: a body with both an error code and a results array, to see the code win.
    expect(await search(json({ code: "InternalError", message: "x", references: SAMPLE.references }))).toMatchObject({ type: "failed", transient: true });
  });

  test("a code that is not known is a transient failure naming it; a success code is not an error", async () => {
    // synthetic: an invented code, and success codes beside a results array.
    expect(await ok("SomethingNew", "odd")).toMatchObject({ type: "failed", transient: true, detail: "Qianfan SomethingNew: odd" });
    for (const code of [0, "0", 200, "200"]) expect(await search(json({ code, references: SAMPLE.references }))).toMatchObject({ type: "hits" });
  });

  test("an empty or non-scalar code is ignored", async () => {
    // synthetic: empty and non-scalar codes beside a results array.
    for (const code of ["", "  ", null, {}, [], true]) expect(await search(json({ code, references: SAMPLE.references }))).toMatchObject({ type: "hits" });
  });
});

describe("baidu errors by HTTP status", () => {
  // guessed (not recorded): status codes with the bodies of the gateway error table (https://cloud.baidu.com/doc/qianfan/s/Qmh4su56e); none is provoked on purpose. Bodies that are not rows of that table are marked synthetic below.
  const status = (code: number, body: unknown, headers: Record<string, string> = {}) => search(json(body, { status: code, headers }));

  test("429 RATE_LIMIT_SEARCH_QPS is throttled, with Retry-After when sent", async () => {
    const body = { code: "RATE_LIMIT_SEARCH_QPS", message: "Exceeding QPS limit for Web Search" };
    expect(await status(429, body)).toMatchObject({ type: "throttled", retryAfterMs: null });
    expect(await status(429, body, { "retry-after": "2" })).toMatchObject({ type: "throttled", retryAfterMs: 2000 });
    expect(await status(429, { code: 276001, message: "Rate limit exceeded error" })).toMatchObject({ type: "throttled" });
  });

  test("429 QUOTA_USER_DAILY_FREE and BILLING_INSUFFICIENT_BALANCE are quota", async () => {
    expect(await status(429, { code: "QUOTA_USER_DAILY_FREE", message: "Daily free quota per user for Web Search exceeded" })).toMatchObject({
      type: "quota",
      resumeAt: null,
    });
    expect(await status(429, { code: "BILLING_INSUFFICIENT_BALANCE", message: "Your account has insufficient balance" })).toMatchObject({ type: "quota" });
  });

  test("a 429 without a readable code stays throttled", async () => {
    // synthetic: a plain-text 429, a 429 with an invented code, and a 429 with an array body.
    expect(await search(new Response("busy", { status: 429 }))).toMatchObject({ type: "throttled" });
    expect(await status(429, { code: "NEW_THING" })).toMatchObject({ type: "throttled" });
    expect(await status(429, [])).toMatchObject({ type: "throttled" });
  });

  test("401 216003 is not transient, whatever the code's type", async () => {
    // synthetic: a bare-string 401 body, and a 403 with a code but no message.
    const message = "Authentication error: ( [Code: InvalidHTTPAuthHeader] )";
    expect(await status(401, { requestId: "r", code: 216003, message })).toMatchObject({ type: "failed", transient: false });
    expect(await status(401, "unauthorized")).toMatchObject({ type: "failed", transient: false });
    expect(await status(403, { code: 276002 })).toMatchObject({ type: "failed", transient: false });
  });

  test("400 parameter codes are rejected, 5xx and gateway errors are transient", async () => {
    // synthetic: an empty 400 body and a bare-string 504 body.
    expect(await status(400, { code: 216002, message: "Parameter invalid error" })).toMatchObject({ type: "rejected" });
    expect(await status(400, {})).toMatchObject({ type: "rejected" });
    expect(await status(502, { code: 282001, message: "Bad gateway error" })).toMatchObject({ type: "failed", transient: true });
    expect(await status(504, "timeout")).toMatchObject({ type: "failed", transient: true });
  });

  test("qianfanCodeFailure maps nothing it does not know", () => {
    expect(qianfanCodeFailure("NEW_THING", "d")).toBeNull();
    expect(qianfanCodeFailure("InvalidArgument", "d")).toEqual({ type: "rejected", detail: "d" });
  });
});
