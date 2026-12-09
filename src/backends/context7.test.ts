import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { context7Error, context7Url, createContext7, parseContext7Results } from "./context7.ts";
import { loadFixture, replay, responseOf, type Fixture } from "./fixtures/fixture.ts";
import { request } from "./fixtures/subjects.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const NOW = 1_700_000_000_000;
const KEY = "test-key-000";
const PAGE = "https://github.com/acme/widgets/blob/main/docs/middleware.mdx";
const KEYED = loadFixture(import.meta.dir, "context7", "search");
const KEYLESS = loadFixture(import.meta.dir, "context7-keyless", "search");
const NOT_FOUND = loadFixture(import.meta.dir, "context7-keyless", "no-documentation-found");
const bodyOf = (fixture: Fixture) => (fixture.exchanges[0]!.response.body as { json: unknown }).json;
const TOKIO = "https://docs.rs/tokio/latest";
const RUNTIME = `${TOKIO}/tokio/runtime/struct.Runtime.html`;
const BUILDER = `${TOKIO}/tokio/runtime/struct.Builder.html`;
const HANDLE_SRC = `${TOKIO}/src/tokio/runtime/handle.rs.html`;
const RUNTIME_SRC = `${TOKIO}/src/tokio/runtime/runtime.rs.html`;
const MOD_SRC = `${TOKIO}/src/tokio/runtime/mod.rs.html?search=`;
const SPAWN_SRC = `${TOKIO}/src/tokio/task/spawn.rs.html?search=`;

// guessed (not recorded): an example whose id is its page's address plus a fragment, as the comment on parseContext7Results says;
// the `#_snippet_N` spelling is not from the service, and every id in the recorded answers is a bare page address
const SEARCH = {
  codeSnippets: [
    {
      codeTitle: "Guard a route",
      codeDescription: "Redirects a request that has no session",
      codeLanguage: "typescript",
      codeId: `${PAGE}#_snippet_0`,
      pageTitle: "Middleware",
      codeList: [{ language: "typescript", code: "export function guard(req) {\n  if (!req.session) return redirect('/login')\n}" }],
      rank: 2,
    },
    { codeTitle: "Second example", codeDescription: "", codeId: "https://github.com/acme/widgets/blob/main/docs/other.mdx#_snippet_3", codeList: [], rank: 4 },
  ],
  infoSnippets: [
    { pageId: PAGE, breadcrumb: "Routing > Middleware", content: "Middleware runs\nbefore a request is completed.", rank: 1 },
    { pageId: "https://github.com/acme/widgets/blob/main/docs/caching.mdx", breadcrumb: "Data > Caching", content: "Responses are cached.", rank: 3 },
  ],
};

function reply(status: number, text: string, headers: Record<string, string> = {}) {
  return { type: "reply" as const, status, headers: new Headers(headers), text };
}

describe("context7Url", () => {
  test("one-call search with a JSON answer; the query is encoded", () => {
    const url = new URL(context7Url({ ...REQUEST, query: "next.js middleware: redirect & rewrite? \"x\"" }));
    expect(url.origin + url.pathname).toBe("https://context7.com/api/v3/search");
    expect(url.searchParams.get("query")).toBe('next.js middleware: redirect & rewrite? "x"');
    expect(url.searchParams.get("type")).toBe("json");
    expect([...url.searchParams.keys()]).toEqual(["query", "type"]);
    expect(new URL(context7Url({ ...REQUEST, query: "q".repeat(900) })).searchParams.get("query")!.length).toBeLessThanOrEqual(400);
  });

  test("builds the requests the service answered when they were recorded", () => {
    for (const fixture of [KEYED, KEYLESS, NOT_FOUND]) expect(context7Url(request(fixture.input))).toBe(fixture.exchanges[0]!.request.url);
  });
});

describe("parseContext7Results", () => {
  test("passages and examples in the service's rank order, one hit per address", () => {
    const raw = parseContext7Results(SEARCH, 8)!;
    expect(raw.map((r) => r.url)).toEqual([
      PAGE,
      "https://github.com/acme/widgets/blob/main/docs/caching.mdx",
      "https://github.com/acme/widgets/blob/main/docs/other.mdx#_snippet_3",
    ]);
    expect(raw[0]).toMatchObject({ title: "Routing > Middleware", snippet: "Middleware runs\nbefore a request is completed.", date: null });
  });

  test("an example is its description followed by the start of its code", () => {
    const raw = parseContext7Results({ ...SEARCH, infoSnippets: [] }, 8)!;
    expect(raw.map((r) => r.title)).toEqual(["Guard a route", "Second example"]);
    expect(raw[0]!.snippet).toBe("Redirects a request that has no session export function guard(req) { if (!req.session) return redirect('/login') }");
    expect(raw[1]!.snippet).toBe("");
  });

  test("an example on a page that already has a higher ranked passage is dropped, so the limit is not spent on a copy", () => {
    expect(parseContext7Results(SEARCH, 8)!.map((r) => r.title)).not.toContain("Guard a route");
  });

  // synthetic: items with no rank and an example with no code title; every recorded item has a rank and a code title
  test("items without a rank come after the ranked ones; the page title stands in for a missing code title", () => {
    const raw = parseContext7Results(
      { infoSnippets: [{ pageId: "https://docs.example.test/a", breadcrumb: "A", content: "a" }, { pageId: "https://docs.example.test/b", breadcrumb: "B", content: "b", rank: 9 }], codeSnippets: [{ codeId: "https://docs.example.test/c", pageTitle: "Page C", codeList: [] }] },
      8,
    )!;
    expect(raw.map((r) => r.title)).toEqual(["B", "A", "Page C"]);
  });

  // synthetic: a 2,000 character example; the recorded ones run from 313 to 1,267 characters
  test("a long code example is cut", () => {
    const raw = parseContext7Results({ codeSnippets: [{ codeId: "https://docs.example.test/x", codeTitle: "Long", codeList: [{ code: "x".repeat(2000) }] }] }, 8)!;
    expect(String(raw[0]!.snippet).length).toBeLessThanOrEqual(300);
  });

  // synthetic: array elements and fields of the wrong type, none of which the service was seen to send
  test("elements and fields of the wrong type are dropped", () => {
    const junk = [null, 5, "x", [1], { pageId: 7, content: "no url" }, { pageId: null }];
    const raw = parseContext7Results({ infoSnippets: [...junk, SEARCH.infoSnippets[0]], codeSnippets: [...junk, { codeId: "https://docs.example.test/z", codeTitle: 5, codeList: "x", rank: "high" }] }, 8)!;
    expect(raw.map((r) => r.url)).toEqual([PAGE, "https://docs.example.test/z"]);
    expect(parseContext7Results({ infoSnippets: [], codeSnippets: [{ codeId: "https://docs.example.test/q", codeList: [null, { code: 3 }, { code: "ok()" }] }] }, 8)![0]!.snippet).toBe("ok()");
  });

  // synthetic: bodies that are not a search answer, and an answer with one list only
  test("a body with neither list is not a result; one list is enough", () => {
    for (const body of [null, {}, [], "x", { infoSnippets: "x", codeSnippets: {} }, { libraryId: "/acme/widgets" }]) expect(parseContext7Results(body, 8)).toBeNull();
    expect(parseContext7Results({ infoSnippets: [] }, 8)).toEqual([]);
  });
});

describe("parseContext7Results on recorded answers", () => {
  test("keyed: 24 snippets become five pages in rank order; on the struct page the rank 1 example beats the rank 3 passage, on runtime.rs the rank 5 passage beats the rank 6 example", () => {
    const body = bodyOf(KEYED) as { infoSnippets: unknown[]; codeSnippets: unknown[] };
    expect(body.infoSnippets.length + body.codeSnippets.length).toBe(24);
    const raw = parseContext7Results(body, 8)!;
    expect(raw.map((r) => r.url)).toEqual([RUNTIME, HANDLE_SRC, RUNTIME_SRC, BUILDER, MOD_SRC]);
    expect(raw.map((r) => r.title)).toEqual(["Runtime::spawn()", "Create Runtime and Get Handle for block_on", "tokio/runtime/", "build", "Create Runtime and Spawn Echo Server"]);
    expect(raw.every((r) => r.date === null)).toBe(true);
  });

  test("keyless: 31 snippets become four pages, led by a passage; on handle.rs the rank 1 passage beats the rank 3 example, on runtime.rs the rank 5 example beats the rank 6 passage", () => {
    const body = bodyOf(KEYLESS) as { infoSnippets: unknown[]; codeSnippets: unknown[] };
    expect(body.infoSnippets.length + body.codeSnippets.length).toBe(31);
    const raw = parseContext7Results(body, 8)!;
    expect(raw.map((r) => r.url)).toEqual([HANDLE_SRC, RUNTIME, RUNTIME_SRC, SPAWN_SRC]);
    expect(raw.map((r) => r.title)).toEqual(["tokio/runtime/", "Runtime::spawn()", "Runtime::enter", "tokio::task::spawn"]);
  });

  test("an example is its description followed by the first 300 characters of its code on one line", () => {
    const snippet = String(parseContext7Results(bodyOf(KEYED), 8)![0]!.snippet);
    expect(snippet).toStartWith(
      "Spawns a future onto the Tokio runtime. The future will start running in the background immediately when `spawn` is called, even if you don't await the returned `JoinHandle` (assuming that the runtime is running). ## Runtime::spawn() ### Description Spawns a future",
    );
    expect(snippet).toHaveLength(213 + 1 + 300);
    expect(snippet).toEndWith("…");
  });
});

describe("context7Error", () => {
  test("404 no_documentation_found is an empty result", () => {
    const { status, headers, body } = NOT_FOUND.exchanges[0]!.response;
    expect(context7Error(reply(status, JSON.stringify((body as { json: unknown }).json), headers))).toEqual({ type: "empty" });
  });

  // synthetic: a 404 that names another error, one that is HTML and one whose body is null; the service was seen to send none of them
  test("another 404 is left to the generic rule, which makes it about this request", () => {
    expect(context7Error(reply(404, '{"error":"version_not_found"}'))).toBeNull();
    expect(context7Error(reply(404, "<html>not found</html>"))).toBeNull();
    expect(context7Error(reply(404, "null"))).toBeNull();
  });

  // guessed (not recorded): a 429 with `RateLimit-Remaining: 0` and `Retry-After`, as https://context7.com/docs/api-guide (named in the adapter's header comment)
  test("429 with nothing remaining is the allowance used up, until Retry-After", () => {
    expect(context7Error(reply(429, "{}", { "ratelimit-remaining": "0", "retry-after": "3600" }), NOW)).toMatchObject({ type: "quota", resumeAt: NOW + 3_600_000 });
  });

  // guessed (not recorded): a 429 with `RateLimit-Reset` as a Unix time, as https://context7.com/docs/api-guide (named in the adapter's header comment)
  test("429 with nothing remaining and only a reset time resumes then; with neither it has no resume time", () => {
    expect(context7Error(reply(429, "{}", { "ratelimit-remaining": "0", "ratelimit-reset": String(NOW / 1000 + 90) }), NOW)).toMatchObject({ type: "quota", resumeAt: NOW + 90_000 });
    expect(context7Error(reply(429, "{}", { "ratelimit-remaining": "0", "ratelimit-reset": String(NOW / 1000 - 90) }), NOW)).toMatchObject({ type: "quota", resumeAt: null });
    expect(context7Error(reply(429, "{}", { "ratelimit-remaining": "0" }), NOW)).toMatchObject({ type: "quota", resumeAt: null });
  });

  // guessed (not recorded): a 429 that still has allowance left, as https://context7.com/docs/api-guide (named in the adapter's header comment)
  test("any other 429 is left to the generic rule, which is a throttle", () => {
    expect(context7Error(reply(429, "{}", { "ratelimit-remaining": "3" }))).toBeNull();
    expect(context7Error(reply(429, "{}"))).toBeNull();
  });

  // guessed (not recorded): the 503 `search_failed` of https://context7.com/openapi.json (named in the adapter's header comment); the 401 body is generic
  test("other statuses are left alone", () => {
    expect(context7Error(reply(503, '{"error":"search_failed"}', { "ratelimit-remaining": "0" }))).toBeNull();
    expect(context7Error(reply(401, "{}"))).toBeNull();
  });
});

describe("createContext7", () => {
  test("a specialist for docs that fits technical queries", () => {
    const backend = createContext7();
    expect(backend).toMatchObject({ id: "context7", family: "context7", specialties: ["docs"], general: false, semanticOnly: false, quality: null });
    expect(backend.enabled()).toBe(true);
    const fits = (query: string) => backend.fit!({ ...REQUEST, query }, { kind: "docs", exact: false, recencyDays: null, chinese: false });
    for (const q of ["useEffect cleanup function", "bun sqlite prepared statement example", "configure nginx reverse proxy", "asyncio.wait_for timeout", "next.js app router middleware"]) {
      expect(fits(q)).toBe(true);
    }
    for (const q of ["tax filing guide for freelancers", "sourdough starter guide", "how to tie a bowline knot"]) expect(fits(q)).toBe(false);
  });

  test("the budget is unknown without a key and monthly 1,000 with one, read at each use", () => {
    let key: string | undefined;
    const backend = createContext7(() => key);
    expect(backend.budget).toEqual({ type: "unknown" });
    key = KEY;
    expect(backend.budget).toEqual({ type: "monthly", limit: 1000 });
    key = "";
    expect(backend.budget).toEqual({ type: "unknown" });
  });

  test("the monthly allowance is not below the number the service reported left on a recorded keyed call", () => {
    const left = Number(KEYED.exchanges[0]!.response.headers["ratelimit-remaining"]);
    const budget = createContext7(() => KEY).budget;
    if (budget.type !== "monthly") throw new Error(`expected a monthly budget, got ${budget.type}`);
    expect(left).toBeGreaterThan(0);
    expect(budget.limit).toBeGreaterThanOrEqual(left);
  });

  test("keyless: no authorization header; keyed: a bearer, read at each call", async () => {
    let key: string | undefined;
    const stub = stubFetch(() => responseOf(KEYED.exchanges[0]!));
    const backend = createContext7(() => key, stub.fetchImpl);
    const first = await backend.search(REQUEST, signal);
    key = KEY;
    await backend.search(REQUEST, signal);
    expect(first).toMatchObject({ type: "hits", hits: [{ backend: "context7", title: "Runtime::spawn()", date: null }, {}, {}, {}, {}] });
    expect(stub.calls.map((c) => c.headers.authorization)).toEqual([undefined, `Bearer ${KEY}`]);
    expect(stub.calls[0]!.headers).toMatchObject({ accept: "application/json", "user-agent": "search-router/0.1.0" });
    expect(stub.calls.every((c) => !c.url.includes(KEY))).toBe(true);
  });

  test("a recorded keyed answer becomes five hits with the example first, each snippet on one line, and the key goes only in the bearer header", async () => {
    const replayed = replay(KEYED);
    const out = await createContext7(() => KEY, replayed.fetchImpl).search(request(KEYED.input), signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    expect(out.hits.map((h) => [h.title, h.url, h.date, h.backend])).toEqual([
      ["Runtime::spawn()", RUNTIME, null, "context7"],
      ["Create Runtime and Get Handle for block_on", HANDLE_SRC, null, "context7"],
      ["tokio/runtime/", RUNTIME_SRC, null, "context7"],
      ["build", BUILDER, null, "context7"],
      ["Create Runtime and Spawn Echo Server", MOD_SRC, null, "context7"],
    ]);
    expect(out.hits.map((h) => h.snippet.length)).toEqual([500, 500, 500, 391, 499]);
    expect(out.hits.some((h) => h.snippet.includes("\n"))).toBe(false);
    expect(out.hits[0]!.snippet).toStartWith("Spawns a future onto the Tokio runtime. The future will start running in the background immediately");
    expect(out.hits[2]!.snippet).toStartWith("/// Runs a future to completion on the Tokio runtime. This is the /// runtime's entry point.");
    expect(out.hits[2]!.snippet).toEndWith("…");
    expect(replayed.calls.map((c) => c.url)).toEqual([KEYED.exchanges[0]!.request.url]);
    expect(replayed.calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(Object.keys(replayed.calls[0]!.headers).sort()).toEqual(["accept", "authorization", "user-agent"]);
  });

  test("a recorded keyless answer becomes four hits with the passage first, and the request has no authorization", async () => {
    const replayed = replay(KEYLESS);
    const out = await createContext7(() => undefined, replayed.fetchImpl).search(request(KEYLESS.input), signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    expect(out.hits.map((h) => [h.title, h.url, h.date, h.backend])).toEqual([
      ["tokio/runtime/", HANDLE_SRC, null, "context7"],
      ["Runtime::spawn()", RUNTIME, null, "context7"],
      ["Runtime::enter", RUNTIME_SRC, null, "context7"],
      ["tokio::task::spawn", SPAWN_SRC, null, "context7"],
    ]);
    expect(out.hits.map((h) => h.snippet.length)).toEqual([499, 500, 495, 436]);
    expect(out.hits.some((h) => h.snippet.includes("\n"))).toBe(false);
    expect(out.hits[0]!.snippet).toStartWith('/// # Examples /// /// ``` /// # #[cfg(not(target_family = "wasm"))]');
    expect(out.hits[2]!.snippet).toStartWith("Enters the runtime context, allowing the current thread to use the runtime's executor for spawning t");
    expect(replayed.calls.map((c) => c.url)).toEqual([KEYLESS.exchanges[0]!.request.url]);
    expect(Object.keys(replayed.calls[0]!.headers).sort()).toEqual(["accept", "user-agent"]);
  });

  test("a recorded query that matches no library is empty, not a failure", async () => {
    const replayed = replay(NOT_FOUND);
    expect(await createContext7(() => undefined, replayed.fetchImpl).search(request(NOT_FOUND.input), signal)).toEqual({ type: "empty" });
    expect(replayed.calls.map((c) => c.url)).toEqual([NOT_FOUND.exchanges[0]!.request.url]);
  });

  // guessed (not recorded): a 200 with two empty lists; the recorded way for a query to match nothing is the 404, so this body was not seen
  test("empty lists and a site that matches nothing are empty", async () => {
    const stub = stubFetch(() => json({ infoSnippets: [], codeSnippets: [] }));
    expect(await createContext7(() => undefined, stub.fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
    const full = stubFetch(() => responseOf(KEYED.exchanges[0]!));
    expect(await createContext7(() => undefined, full.fetchImpl).search({ ...REQUEST, site: "docs.example.test" }, signal)).toEqual({ type: "empty" });
    const onSite = await createContext7(() => undefined, full.fetchImpl).search({ ...REQUEST, site: "docs.rs" }, signal);
    if (onSite.type !== "hits") throw new Error(`expected hits, got ${onSite.type}`);
    expect(onSite.hits.map((h) => h.url)).toEqual([RUNTIME, HANDLE_SRC, RUNTIME_SRC, BUILDER, MOD_SRC]);
  });

  // the first line is the recorded 404; the others are guessed (not recorded): the status codes and rate-limit headers of
  // https://context7.com/docs/api-guide (named in the adapter's header comment) and the 503 `search_failed` of https://context7.com/openapi.json
  test("each documented error becomes its outcome", async () => {
    const run = (response: () => Response) => createContext7(() => undefined, stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => responseOf(NOT_FOUND.exchanges[0]!))).toEqual({ type: "empty" });
    // synthetic: a 404 that names another error
    expect(await run(() => json({ error: "version_not_found" }, { status: 404 }))).toMatchObject({ type: "rejected" });
    expect(await run(() => new Response("{}", { status: 429, headers: { "retry-after": "20" } }))).toMatchObject({ type: "throttled", retryAfterMs: 20_000 });
    expect(await run(() => new Response("{}", { status: 429, headers: { "ratelimit-remaining": "0", "retry-after": "86400" } }))).toMatchObject({ type: "quota" });
    expect(await run(() => json({ error: "search_failed", message: "x" }, { status: 503 }))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => new Response("{}", { status: 401 }))).toMatchObject({ type: "failed", transient: false });
    expect(await run(() => new Response("{}", { status: 402 }))).toMatchObject({ type: "quota" });
    expect(await run(() => new Response("{}", { status: 400 }))).toMatchObject({ type: "rejected" });
  });

  // guessed (not recorded): a 429 carrying `RateLimit-Reset` as a Unix time, as https://context7.com/docs/api-guide (named in the adapter's header comment)
  test("the quota resumes at the reset time the service gave", async () => {
    const reset = Math.floor(Date.now() / 1000) + 300;
    const out = await createContext7(
      () => KEY,
      stubFetch(() => new Response("{}", { status: 429, headers: { "ratelimit-remaining": "0", "ratelimit-reset": String(reset) } })).fetchImpl,
    ).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "quota", resumeAt: reset * 1000 });
  });

  // synthetic: a body that is not JSON, one with neither list, a 202 and lists of junk; the service was seen to send none of them
  test("malformed bodies are transient failures", async () => {
    const run = (response: () => Response) => createContext7(() => undefined, stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => new Response("### markdown, not JSON"))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => json({}))).toMatchObject({ type: "failed", transient: true, detail: "unexpected result shape" });
    expect(await run(() => json({ error: "accepted" }, { status: 202 }))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => json({ infoSnippets: [null, 5, "x"], codeSnippets: [[]] }))).toEqual({ type: "empty" });
  });
});
