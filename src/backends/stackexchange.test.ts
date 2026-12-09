import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { loadFixture, replay, responseOf } from "./fixtures/fixture.ts";
import { request } from "./fixtures/subjects.ts";
import { createStackExchange, parseStackExchangeResults, stackExchangeError, stackExchangeFailure, stackExchangeText, stackExchangeUrl } from "./stackexchange.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const NOW = 1_700_000_000_000;
const KEY = "test-key-000";
const RECORDED = loadFixture(import.meta.dir, "stackexchange", "search");
const NO_RESULTS = loadFixture(import.meta.dir, "stackexchange", "no-results");
const REAL = (RECORDED.exchanges[0]!.response.body as { json: { items: unknown[]; quota_max: number } }).json;
const QUESTIONS = [35269179, 32317154, 69080597, 25377637, 36795819, 68959632, 71873824, 28454203, 72479193, 34287402];

// synthetic: the recorded answer holds ten question items and no answer item, each question with an answer count, a
// score and both dates. These four are written by hand from the documented item shape: a title with markup, answer
// items, one answer and a negative score, and a question with no dates.
const HANDWRITTEN = {
  items: [
    {
      item_type: "question",
      question_id: 1001,
      title: "Why does <code>map</code> say &quot;undefined&quot; &amp; fail?",
      excerpt: "Cannot read properties of <span class=\"highlight\">undefined</span> (reading &#39;map&#39;) in a &lt;List&gt; component",
      score: 12,
      answer_count: 3,
      has_accepted_answer: true,
      last_activity_date: 1_760_000_000,
      creation_date: 1_700_000_000,
    },
    { item_type: "answer", question_id: 1001, answer_id: 55, title: "same question", excerpt: "an answer", score: 40 },
    { item_type: "answer", question_id: 1002, answer_id: 56, title: "Second question", excerpt: "Check <span class=\"highlight\">props</span> first", score: 7, creation_date: 1_650_000_000 },
    { item_type: "question", question_id: 1003, title: "One answer", excerpt: "x", score: -2, answer_count: 1, has_accepted_answer: false },
  ],
  has_more: false,
  quota_max: 300,
  quota_remaining: 299,
};

function errorBody(name: string, id: number, message: string): Response {
  return json({ error_id: id, error_name: name, error_message: message }, { status: 400 });
}

describe("stackExchangeUrl", () => {
  test("sends the query, the site and the paging; the key and the date only when there are any", () => {
    const url = new URL(stackExchangeUrl({ ...REQUEST, query: "TypeError: x is not a function & \"quoted\" +plus", maxResults: 5 }, ""));
    expect(url.origin + url.pathname).toBe("https://api.stackexchange.com/2.3/search/excerpts");
    expect(url.searchParams.get("q")).toBe('TypeError: x is not a function & "quoted" +plus');
    expect(url.searchParams.get("site")).toBe("stackoverflow");
    expect(url.searchParams.get("sort")).toBe("relevance");
    expect(url.searchParams.get("order")).toBe("desc");
    expect(url.searchParams.get("pagesize")).toBe("10");
    expect(url.searchParams.has("key")).toBe(false);
    expect(url.searchParams.has("fromdate")).toBe(false);
  });

  test("a key goes in the key parameter and `after` becomes fromdate in unix seconds", () => {
    const url = new URL(stackExchangeUrl({ ...REQUEST, after: "2025-01-02" }, KEY));
    expect(url.searchParams.get("key")).toBe(KEY);
    expect(url.searchParams.get("fromdate")).toBe(String(Date.UTC(2025, 0, 2) / 1000));
  });

  test("pagesize stays within the API's 100 and a long query is cut", () => {
    const url = new URL(stackExchangeUrl({ ...REQUEST, query: "e".repeat(900), maxResults: 20 }, ""));
    expect(url.searchParams.get("pagesize")).toBe("40");
    expect(url.searchParams.get("q")!.length).toBeLessThanOrEqual(400);
    expect(new URL(stackExchangeUrl({ ...REQUEST, maxResults: 20 }, "")).searchParams.get("pagesize")).toBe("40");
  });

  test("builds the requests the service answered when they were recorded", () => {
    expect(stackExchangeUrl(request(RECORDED.input), "")).toBe(RECORDED.exchanges[0]!.request.url);
    expect(stackExchangeUrl(request(NO_RESULTS.input), "")).toBe(NO_RESULTS.exchanges[0]!.request.url);
  });
});

describe("stackExchangeText", () => {
  test("removes the highlight spans, then decodes entities", () => {
    expect(stackExchangeText('a <span class="highlight">b</span> c')).toBe("a b c");
    expect(stackExchangeText("x &lt;div&gt; &amp;amp; &quot;q&quot; &#39;s&#39; &#x41;")).toBe("x <div> &amp; \"q\" 's' A");
  });
  test("an escaped tag in the text is not removed as markup", () => {
    expect(stackExchangeText("use &lt;span&gt; here")).toBe("use <span> here");
  });
  // synthetic: an entity name the table lacks and a numeric entity beyond the Unicode range, which no answer recorded has
  test("an unknown entity or a code point out of range is left as it is", () => {
    expect(stackExchangeText("&bogus; &#99999999;")).toBe("&bogus; &#99999999;");
  });
});

describe("parseStackExchangeResults", () => {
  test("a recorded answer is a hit per question, linked to the question, dated from the last activity", () => {
    const raw = parseStackExchangeResults(REAL, 20)!;
    expect(raw.map((r) => r.url)).toEqual(QUESTIONS.map((id) => `https://stackoverflow.com/questions/${id}`));
    // the first question was created in 2016 and answered again in 2025: the date is the last activity
    expect(raw.map((r) => r.date)).toEqual(["2025-04-02", "2025-01-25", "2025-01-31", "2022-06-09", "2023-08-30", "2024-04-25", "2024-07-17", "2024-01-29", "2024-05-08", "2022-03-30"]);
    expect(raw.map((r) => r.title)).toEqual([
      "Angular: conditional class with *ngClass",
      "React - uncaught TypeError: Cannot read property 'setState' of undefined",
      "× TypeError: Cannot read properties of undefined (reading 'map')",
      "Datatables: Cannot read property 'mData' of undefined",
      "When should I use curly braces for ES6 import?",
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "Copy text to clipboard: Cannot read properties of undefined reading 'writeText'",
      "JQuery Datatables : Cannot read property 'aDataSort' of undefined",
      "ERROR Cannot read properties of undefined (reading 'configurations'). TypeError: Cannot read properties of undefined (reading 'configurations')",
      "DataTables: Cannot read property 'length' of undefined",
    ]);
    expect(raw.map((r) => String(r.snippet).split(". ")[0])).toEqual([
      "Question, 26 answers, one accepted, score 1247",
      "Question, 21 answers, one accepted, score 454",
      "Question, 27 answers, score 108",
      "Question, 22 answers, score 410",
      "Question, 12 answers, one accepted, score 1173",
      "Question, 5 answers, one accepted, score 58",
      "Question, 5 answers, one accepted, score 80",
      "Question, 16 answers, score 131",
      "Question, 9 answers, score 9",
      "Question, 12 answers, one accepted, score 105",
    ]);
  });

  test("the highlight spans of a recorded excerpt are removed and its escaped text decoded", () => {
    const raw = parseStackExchangeResults(REAL, 20)!;
    expect(raw[0]!.snippet).toBe(
      "Question, 26 answers, one accepted, score 1247. I am getting the following error:\n\nCannot read property 'remove' of undefined at BrowserDomAdapter.removeClass\n\n" +
        "<ol>\n  <li *ngClass=\"{active: step==='step1'}\" (click)=\"step='step1'\">Step1</li>\n  <li *ngClass &hellip; ",
    );
    expect(raw[2]!.snippet).toBe(
      "Question, 27 answers, score 108. When I try to run this code it gives me this error:\n\n× TypeError: Cannot read properties of undefined (reading 'map')\n\nWhy does it happen? How can I make it work? &hellip; ",
    );
    // a named entity the table lacks is left for the shared text cleaning, which decodes it
    expect(raw.every((r) => String(r.snippet).endsWith("&hellip; "))).toBe(true);
    for (const r of raw) expect(`${r.title}${r.snippet}`).not.toMatch(/<span|&#\d+;|&quot;|&lt;|&gt;|&amp;/);
  });

  test("a recorded empty answer has no hits", () => {
    expect(parseStackExchangeResults((NO_RESULTS.exchanges[0]!.response.body as { json: unknown }).json, 8)).toEqual([]);
  });

  test("an answer item has its own facts, a question with no counts or dates has none, and the date falls back to the creation", () => {
    const raw = parseStackExchangeResults(HANDWRITTEN, 8)!;
    expect(raw.map((r) => r.url)).toEqual([
      "https://stackoverflow.com/questions/1001",
      "https://stackoverflow.com/questions/1002",
      "https://stackoverflow.com/questions/1003",
    ]);
    expect(raw[0]).toEqual({
      title: 'Why does map say "undefined" & fail?',
      url: "https://stackoverflow.com/questions/1001",
      snippet: "Question, 3 answers, one accepted, score 12. Cannot read properties of undefined (reading 'map') in a <List> component",
      date: "2025-10-09",
    });
    expect(raw[1]).toMatchObject({ snippet: "Answer, score 7. Check props first", date: "2022-04-15" });
    expect(raw[2]).toMatchObject({ snippet: "Question, 1 answer, score -2. x", date: null });
  });

  test("an answer ranked before its question still produces one hit for the question", () => {
    const raw = parseStackExchangeResults({ items: [HANDWRITTEN.items[1], HANDWRITTEN.items[0]] }, 8)!;
    expect(raw).toHaveLength(1);
    expect(raw[0]!.snippet).toStartWith("Answer, score 40.");
  });

  test("the limit counts hits, not duplicate items", () => {
    expect(parseStackExchangeResults(HANDWRITTEN, 2)!.map((r) => r.url)).toEqual(["https://stackoverflow.com/questions/1001", "https://stackoverflow.com/questions/1002"]);
  });

  // synthetic: items the service never sends (no id, a string id, a fractional or negative one, wrong types), to see what is dropped
  test("items without a usable question id, and values of the wrong type, are dropped", () => {
    const junk = [null, 5, "text", [1], { title: "no id" }, { question_id: "7", title: "string id" }, { question_id: 1.5 }, { question_id: -1 }];
    const raw = parseStackExchangeResults({ items: [...junk, { question_id: 9, title: 5, excerpt: { a: 1 }, score: "high", last_activity_date: "soon", creation_date: -4 }] }, 8)!;
    expect(raw).toEqual([{ title: "", url: "https://stackoverflow.com/questions/9", snippet: "Question. ", date: null }]);
  });

  // synthetic: bodies that are not an excerpt search answer
  test("a body without an items array is not a result", () => {
    expect(parseStackExchangeResults({}, 8)).toBeNull();
    expect(parseStackExchangeResults({ items: "x" }, 8)).toBeNull();
    expect(parseStackExchangeResults(null, 8)).toBeNull();
    expect(parseStackExchangeResults([], 8)).toBeNull();
  });
});

// guessed (not recorded): the error bodies below follow https://api.stackexchange.com/docs/error-handling, which gives HTTP
// 400 with error_id, error_name and error_message; no error answer was recorded.
describe("stackExchangeFailure", () => {
  test("throttle_violation with a number of seconds is the allowance used up until then", () => {
    const body = { error_id: 502, error_name: "throttle_violation", error_message: "too many requests from this IP, more requests available in 68492 seconds" };
    expect(stackExchangeFailure(body, NOW)).toMatchObject({ type: "quota", resumeAt: NOW + 68_492_000 });
  });
  test("throttle_violation without a number is a short throttle", () => {
    const body = { error_id: 502, error_name: "throttle_violation", error_message: "Violation of backoff parameter" };
    expect(stackExchangeFailure(body, NOW)).toMatchObject({ type: "throttled", retryAfterMs: null });
    expect(stackExchangeFailure({ error_name: "throttle_violation" }, NOW)).toMatchObject({ type: "throttled" });
  });
  test("temporarily_unavailable and internal_error are transient failures", () => {
    expect(stackExchangeFailure({ error_id: 503, error_name: "temporarily_unavailable", error_message: "back off" })).toMatchObject({ type: "failed", transient: true });
    expect(stackExchangeFailure({ error_id: 500, error_name: "internal_error", error_message: "oops" })).toMatchObject({ type: "failed", transient: true });
  });
  test("bad_parameter is about this request", () => {
    expect(stackExchangeFailure({ error_id: 400, error_name: "bad_parameter", error_message: "q is too long" })).toMatchObject({ type: "rejected" });
  });
  // synthetic: an error name the adapter does not read, and values that are no error object
  test("a name it does not read, or no object, is null", () => {
    expect(stackExchangeFailure({ error_name: "access_denied" })).toBeNull();
    expect(stackExchangeFailure({})).toBeNull();
    expect(stackExchangeFailure(null)).toBeNull();
    expect(stackExchangeFailure("x")).toBeNull();
  });
});

// guessed (not recorded): the error bodies follow https://api.stackexchange.com/docs/error-handling, as above
describe("stackExchangeError", () => {
  const reply =(status: number, text: string) => ({ type: "reply" as const, status, headers: new Headers(), text });
  test("an error body of an HTTP 400 is read before the generic rules", () => {
    const text = JSON.stringify({ error_id: 502, error_name: "throttle_violation", error_message: "more requests available in 10 seconds" });
    expect(stackExchangeError(reply(400, text), NOW)).toMatchObject({ type: "quota", resumeAt: NOW + 10_000 });
  });
  // synthetic: a 400 whose body is a page, and one that names an error the adapter does not read
  test("a 400 that is not an error body, or names an error it does not read, is rejected by the generic rule", () => {
    expect(stackExchangeError(reply(400, "<html>bad request</html>"))).toMatchObject({ type: "rejected" });
    expect(stackExchangeError(reply(400, '{"error_name":"access_denied","error_message":"no"}'))).toMatchObject({ type: "rejected" });
  });
  test("other statuses keep the generic rules, whatever the body says", () => {
    const body = '{"error_name":"bad_parameter"}';
    expect(stackExchangeError(reply(503, body))).toMatchObject({ type: "failed", transient: true });
    expect(stackExchangeError(reply(429, body))).toMatchObject({ type: "throttled" });
    expect(stackExchangeError(reply(403, body))).toMatchObject({ type: "failed", transient: false });
  });
});

describe("createStackExchange", () => {
  test("describes itself as a specialist for errors with no fit", () => {
    const backend = createStackExchange();
    expect(backend).toMatchObject({ id: "stackexchange", family: "stackexchange", specialties: ["error"], general: false, semanticOnly: false, quality: null });
    expect(backend.fit).toBeUndefined();
    expect(backend.enabled()).toBe(true);
    expect(backend.costOf(REQUEST)).toBe(1);
  });

  test("the daily budget follows the key, read at each use", () => {
    let key: string | undefined;
    const backend = createStackExchange(() => key);
    // the recorded answer reports the keyless day: 300 requests
    expect(backend.budget).toEqual({ type: "daily", limit: REAL.quota_max });
    key = KEY;
    expect(backend.budget).toEqual({ type: "daily", limit: 10_000 });
    key = "";
    expect(backend.budget).toEqual({ type: "daily", limit: 300 });
  });

  test("a recorded answer becomes hits; no key is sent without one, and only a json accept header", async () => {
    const replayed = replay(RECORDED);
    const out = await createStackExchange(() => undefined, replayed.fetchImpl).search(request(RECORDED.input), signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    expect(out.hits.map((h) => [h.url, h.date, h.backend])).toEqual([
      ["https://stackoverflow.com/questions/35269179", "2025-04-02", "stackexchange"],
      ["https://stackoverflow.com/questions/32317154", "2025-01-25", "stackexchange"],
      ["https://stackoverflow.com/questions/69080597", "2025-01-31", "stackexchange"],
      ["https://stackoverflow.com/questions/25377637", "2022-06-09", "stackexchange"],
      ["https://stackoverflow.com/questions/36795819", "2023-08-30", "stackexchange"],
    ]);
    expect(out.hits[2]).toMatchObject({
      title: "× TypeError: Cannot read properties of undefined (reading 'map')",
      snippet: "Question, 27 answers, score 108. When I try to run this code it gives me this error: × TypeError: Cannot read properties of undefined (reading 'map') Why does it happen? How can I make it work? …",
    });
    // the excerpt's ellipsis entity reaches the reader as the character
    for (const hit of out.hits) expect(hit.snippet).toEndWith(" …");
    expect(replayed.calls.map((c) => c.url)).toEqual([RECORDED.exchanges[0]!.request.url]);
    expect(new URL(replayed.calls[0]!.url).searchParams.has("key")).toBe(false);
    expect(replayed.calls[0]!.headers.authorization).toBeUndefined();
    expect(replayed.calls[0]!.headers.accept).toBe("application/json");
    expect(replayed.calls[0]!.headers["user-agent"]).toBe("search-router/0.1.0");
  });

  test("every recorded question is a hit when ten are asked for", async () => {
    const out = await createStackExchange(() => undefined, replay(RECORDED).fetchImpl).search({ ...request(RECORDED.input), maxResults: 10 }, signal);
    expect(out.type === "hits" ? out.hits.map((h) => h.url.split("/").pop()) : out).toEqual(QUESTIONS.map(String));
  });

  test("a key is sent as the key parameter, and a key set later is used by the next call", async () => {
    let key: string | undefined;
    const stub = stubFetch(() => responseOf(RECORDED.exchanges[0]!));
    const backend = createStackExchange(() => key, stub.fetchImpl);
    await backend.search(REQUEST, signal);
    key = KEY;
    await backend.search(REQUEST, signal);
    expect(stub.calls.map((c) => new URL(c.url).searchParams.get("key"))).toEqual([null, KEY]);
  });

  test("the recorded empty answer is empty", async () => {
    const replayed = replay(NO_RESULTS);
    expect(await createStackExchange(() => undefined, replayed.fetchImpl).search(request(NO_RESULTS.input), signal)).toEqual({ type: "empty" });
    expect(replayed.calls.map((c) => c.url)).toEqual([NO_RESULTS.exchanges[0]!.request.url]);
  });

  test("an answer with only other sites' hosts under `site` is empty; the site it came from keeps its hits", async () => {
    const other = replay(RECORDED);
    expect(await createStackExchange(() => undefined, other.fetchImpl).search({ ...request(RECORDED.input), site: "serverfault.com" }, signal)).toEqual({ type: "empty" });
    const same = replay(RECORDED);
    expect(await createStackExchange(() => undefined, same.fetchImpl).search({ ...request(RECORDED.input), site: "stackoverflow.com" }, signal)).toMatchObject({ type: "hits" });
  });

  // guessed (not recorded): the error answers below follow https://api.stackexchange.com/docs/error-handling; the 502 with a
  // plain body is a proxy answer, not an API one
  test("each documented error becomes its outcome", async () => {
    const run = (response: () => Response) => createStackExchange(() => undefined, stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => errorBody("throttle_violation", 502, "too many requests from this IP, more requests available in 3600 seconds"))).toMatchObject({ type: "quota" });
    expect(await run(() => errorBody("throttle_violation", 502, "Violation of backoff parameter"))).toMatchObject({ type: "throttled", retryAfterMs: null });
    expect(await run(() => errorBody("temporarily_unavailable", 503, "back off"))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => errorBody("internal_error", 500, "x"))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => errorBody("bad_parameter", 400, "x"))).toMatchObject({ type: "rejected" });
    expect(await run(() => new Response("gateway", { status: 502 }))).toMatchObject({ type: "failed", transient: true });
  });

  // guessed (not recorded): the throttle message, https://api.stackexchange.com/docs/error-handling and /docs/throttle
  test("the quota's resume time is the seconds the message names", async () => {
    const before = Date.now();
    const out = await createStackExchange(
      () => undefined,
      stubFetch(() => errorBody("throttle_violation", 502, "more requests available in 120 seconds")).fetchImpl,
    ).search(REQUEST, signal);
    expect(out.type).toBe("quota");
    const resumeAt = out.type === "quota" ? out.resumeAt! : 0;
    expect(resumeAt).toBeGreaterThanOrEqual(before + 120_000);
    expect(resumeAt).toBeLessThan(Date.now() + 121_000);
  });

  // synthetic: answers that are not the excerpt search shape: a page, an empty object, no array, null, an array of junk
  test("malformed bodies are transient failures, not exceptions", async () => {
    const run = (response: () => Response) => createStackExchange(() => undefined, stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => new Response("<html>"))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => json({}))).toMatchObject({ type: "failed", transient: true, detail: "unexpected result shape" });
    expect(await run(() => json({ items: {} }))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => json(null))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => json({ items: [null, 5, "x", [], { question_id: null }] }))).toEqual({ type: "empty" });
  });

  // synthetic: a transport error whose message quotes the request URL, which carries the key
  test("a network error that quotes the request URL never leaks the key", async () => {
    const broken = (async (url: string) => {
      throw new Error(`unable to connect to ${url}`);
    }) as unknown as typeof fetch;
    const out = await createStackExchange(() => KEY, broken).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "failed", transient: true });
    expect(JSON.stringify(out)).not.toContain(KEY);
    expect(JSON.stringify(out)).toContain("[key]");
  });
});
