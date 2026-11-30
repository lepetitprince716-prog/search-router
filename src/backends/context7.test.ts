import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { context7Error, context7Url, createContext7, parseContext7Results } from "./context7.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const NOW = 1_700_000_000_000;
const KEY = "test-key-000";
const PAGE = "https://github.com/acme/widgets/blob/main/docs/middleware.mdx";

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

  test("items without a rank come after the ranked ones; the page title stands in for a missing code title", () => {
    const raw = parseContext7Results(
      { infoSnippets: [{ pageId: "https://docs.example.test/a", breadcrumb: "A", content: "a" }, { pageId: "https://docs.example.test/b", breadcrumb: "B", content: "b", rank: 9 }], codeSnippets: [{ codeId: "https://docs.example.test/c", pageTitle: "Page C", codeList: [] }] },
      8,
    )!;
    expect(raw.map((r) => r.title)).toEqual(["B", "A", "Page C"]);
  });

  test("a long code example is cut", () => {
    const raw = parseContext7Results({ codeSnippets: [{ codeId: "https://docs.example.test/x", codeTitle: "Long", codeList: [{ code: "x".repeat(2000) }] }] }, 8)!;
    expect(String(raw[0]!.snippet).length).toBeLessThanOrEqual(300);
  });

  test("elements and fields of the wrong type are dropped", () => {
    const junk = [null, 5, "x", [1], { pageId: 7, content: "no url" }, { pageId: null }];
    const raw = parseContext7Results({ infoSnippets: [...junk, SEARCH.infoSnippets[0]], codeSnippets: [...junk, { codeId: "https://docs.example.test/z", codeTitle: 5, codeList: "x", rank: "high" }] }, 8)!;
    expect(raw.map((r) => r.url)).toEqual([PAGE, "https://docs.example.test/z"]);
    expect(parseContext7Results({ infoSnippets: [], codeSnippets: [{ codeId: "https://docs.example.test/q", codeList: [null, { code: 3 }, { code: "ok()" }] }] }, 8)![0]!.snippet).toBe("ok()");
  });

  test("a body with neither list is not a result; one list is enough", () => {
    for (const body of [null, {}, [], "x", { infoSnippets: "x", codeSnippets: {} }, { libraryId: "/acme/widgets" }]) expect(parseContext7Results(body, 8)).toBeNull();
    expect(parseContext7Results({ infoSnippets: [] }, 8)).toEqual([]);
  });
});

describe("context7Error", () => {
  test("404 no_documentation_found is an empty result", () => {
    expect(context7Error(reply(404, '{"error":"no_documentation_found","message":"No documentation library matched the request."}'))).toEqual({ type: "empty" });
  });

  test("another 404 is left to the generic rule, which makes it about this request", () => {
    expect(context7Error(reply(404, '{"error":"version_not_found"}'))).toBeNull();
    expect(context7Error(reply(404, "<html>not found</html>"))).toBeNull();
    expect(context7Error(reply(404, "null"))).toBeNull();
  });

  test("429 with nothing remaining is the allowance used up, until Retry-After", () => {
    expect(context7Error(reply(429, "{}", { "ratelimit-remaining": "0", "retry-after": "3600" }), NOW)).toMatchObject({ type: "quota", resumeAt: NOW + 3_600_000 });
  });

  test("429 with nothing remaining and only a reset time resumes then; with neither it has no resume time", () => {
    expect(context7Error(reply(429, "{}", { "ratelimit-remaining": "0", "ratelimit-reset": String(NOW / 1000 + 90) }), NOW)).toMatchObject({ type: "quota", resumeAt: NOW + 90_000 });
    expect(context7Error(reply(429, "{}", { "ratelimit-remaining": "0", "ratelimit-reset": String(NOW / 1000 - 90) }), NOW)).toMatchObject({ type: "quota", resumeAt: null });
    expect(context7Error(reply(429, "{}", { "ratelimit-remaining": "0" }), NOW)).toMatchObject({ type: "quota", resumeAt: null });
  });

  test("any other 429 is left to the generic rule, which is a throttle", () => {
    expect(context7Error(reply(429, "{}", { "ratelimit-remaining": "3" }))).toBeNull();
    expect(context7Error(reply(429, "{}"))).toBeNull();
  });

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

  test("keyless: no authorization header; keyed: a bearer, read at each call", async () => {
    let key: string | undefined;
    const stub = stubFetch(() => json(SEARCH));
    const backend = createContext7(() => key, stub.fetchImpl);
    const first = await backend.search(REQUEST, signal);
    key = KEY;
    await backend.search(REQUEST, signal);
    expect(first).toMatchObject({ type: "hits", hits: [{ backend: "context7", title: "Routing > Middleware", date: null }, {}, {}] });
    expect(stub.calls.map((c) => c.headers.authorization)).toEqual([undefined, `Bearer ${KEY}`]);
    expect(stub.calls[0]!.headers).toMatchObject({ accept: "application/json", "user-agent": "search-router/0.1.0" });
    expect(stub.calls.every((c) => !c.url.includes(KEY))).toBe(true);
  });

  test("empty lists and a site that matches nothing are empty", async () => {
    const stub = stubFetch(() => json({ infoSnippets: [], codeSnippets: [] }));
    expect(await createContext7(() => undefined, stub.fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
    const full = stubFetch(() => json(SEARCH));
    expect(await createContext7(() => undefined, full.fetchImpl).search({ ...REQUEST, site: "docs.example.test" }, signal)).toEqual({ type: "empty" });
    expect(await createContext7(() => undefined, full.fetchImpl).search({ ...REQUEST, site: "github.com" }, signal)).toMatchObject({ type: "hits" });
  });

  test("each documented error becomes its outcome", async () => {
    const run = (response: () => Response) => createContext7(() => undefined, stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => json({ error: "no_documentation_found", message: "x" }, { status: 404 }))).toEqual({ type: "empty" });
    expect(await run(() => json({ error: "version_not_found" }, { status: 404 }))).toMatchObject({ type: "rejected" });
    expect(await run(() => new Response("{}", { status: 429, headers: { "retry-after": "20" } }))).toMatchObject({ type: "throttled", retryAfterMs: 20_000 });
    expect(await run(() => new Response("{}", { status: 429, headers: { "ratelimit-remaining": "0", "retry-after": "86400" } }))).toMatchObject({ type: "quota" });
    expect(await run(() => json({ error: "search_failed", message: "x" }, { status: 503 }))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => new Response("{}", { status: 401 }))).toMatchObject({ type: "failed", transient: false });
    expect(await run(() => new Response("{}", { status: 402 }))).toMatchObject({ type: "quota" });
    expect(await run(() => new Response("{}", { status: 400 }))).toMatchObject({ type: "rejected" });
  });

  test("the quota resumes at the reset time the service gave", async () => {
    const reset = Math.floor(Date.now() / 1000) + 300;
    const out = await createContext7(
      () => KEY,
      stubFetch(() => new Response("{}", { status: 429, headers: { "ratelimit-remaining": "0", "ratelimit-reset": String(reset) } })).fetchImpl,
    ).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "quota", resumeAt: reset * 1000 });
  });

  test("malformed bodies are transient failures", async () => {
    const run = (response: () => Response) => createContext7(() => undefined, stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => new Response("### markdown, not JSON"))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => json({}))).toMatchObject({ type: "failed", transient: true, detail: "unexpected result shape" });
    expect(await run(() => json({ error: "accepted" }, { status: 202 }))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => json({ infoSnippets: [null, 5, "x"], codeSnippets: [[]] }))).toEqual({ type: "empty" });
  });
});
