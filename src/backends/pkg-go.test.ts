import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { loadFixture, replay, responseOf } from "./fixtures/fixture.ts";
import { request } from "./fixtures/subjects.ts";
import { createPkgGo, parsePkgGoResults, pkgGoUrl } from "./pkg-go.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const RECORDED = loadFixture(import.meta.dir, "pkg-go", "search");
const NO_RESULTS = loadFixture(import.meta.dir, "pkg-go", "no-results");
const REAL = (RECORDED.exchanges[0]!.response.body as { json: unknown }).json;
const PATHS = ["husobee/vestigo", "lovego/goa", "improbable-eng/go-httpwares", "gookit/rux", "celrenheit/lion", "eudore/eudore", "gohf-http/gohf/v6", "gernest/alien", "GuilhermeCaruso/bellt", "insionng/vodka"].map((path) => `github.com/${path}`);

// synthetic: a synopsis with no final stop, a package imported by one package, and a package with nothing but its path; the
// ten recorded packages each have a stop or no synopsis, an import count above one and a module
const HANDWRITTEN = {
  items: [
    {
      packagePath: "example.test/acme/retry",
      modulePath: "example.test/acme/retry",
      version: "v1.4.2",
      synopsis: "Package retry runs a function again with backoff",
      importedByCounts: { packages: 1520, modules: 900 },
    },
    {
      packagePath: "example.test/acme/retry/jitter",
      modulePath: "example.test/acme/retry",
      version: "v1.4.2",
      synopsis: "Package jitter adds random delay.",
      importedByCounts: { packages: 1, modules: 1 },
    },
    { packagePath: "example.test/acme/bare" },
  ],
  nextPageToken: "abc",
};

describe("pkgGoUrl", () => {
  test("the stable route by default, the query and the page size encoded", () => {
    const url = new URL(pkgGoUrl({ ...REQUEST, query: "retry with backoff & jitter", maxResults: 5 }));
    expect(url.origin + url.pathname).toBe("https://pkg.go.dev/v1/search");
    expect(url.searchParams.get("q")).toBe("retry with backoff & jitter");
    expect(url.searchParams.get("limit")).toBe("10");
    expect([...url.searchParams.keys()]).toEqual(["q", "limit"]);
    expect(new URL(pkgGoUrl(REQUEST, "v1beta")).pathname).toBe("/v1beta/search");
    expect(new URL(pkgGoUrl({ ...REQUEST, query: "q".repeat(900) })).searchParams.get("q")!.length).toBeLessThanOrEqual(400);
  });

  test("builds the requests the service answered when they were recorded", () => {
    expect(pkgGoUrl(request(RECORDED.input))).toBe(RECORDED.exchanges[0]!.request.url);
    expect(pkgGoUrl(request(NO_RESULTS.input))).toBe(NO_RESULTS.exchanges[0]!.request.url);
  });
});

describe("parsePkgGoResults", () => {
  test("a recorded answer is a hit per package with its synopsis, module version and import count; no dates", () => {
    const raw = parsePkgGoResults(REAL, 8)!;
    expect(raw.map((r) => r.title)).toEqual(PATHS);
    expect(raw.map((r) => r.url)).toEqual(PATHS.map((path) => `https://pkg.go.dev/${path}`));
    expect(raw.every((r) => r.date === null)).toBe(true);
    expect(raw[0]!.snippet).toBe("Package vestigo implements a performant, stand-alone, HTTP compliant URL Router for go web applications. Module github.com/husobee/vestigo@v1.1.1, imported by 126 packages.");
    // no synopsis: the snippet is the module and its import count
    expect(raw[1]!.snippet).toBe("Module github.com/lovego/goa@v0.4.8, imported by 31 packages.");
    // a pseudo-version, and a synopsis that opens with a backtick
    expect(raw[2]!.snippet).toBe("`httpwares` is a collection of middlewares (server-side) and tripperwares (client-side) for vanilla Golang HTTP libs. Module github.com/improbable-eng/go-httpwares@v0.0.0-20200609095714-edc8019f93cc, imported by 59 packages.");
    expect(raw[9]!.snippet).toBe("Package vodka implements a fast and unfancy HTTP server framework for Go (Golang). Module github.com/insionng/vodka@v2.0.0+incompatible, imported by 14 packages.");
  });

  test("a synopsis with no final stop gets one, one package is singular, a bare package has an empty snippet", () => {
    const raw = parsePkgGoResults(HANDWRITTEN, 8)!;
    expect(raw).toEqual([
      {
        title: "example.test/acme/retry",
        url: "https://pkg.go.dev/example.test/acme/retry",
        snippet: "Package retry runs a function again with backoff. Module example.test/acme/retry@v1.4.2, imported by 1520 packages.",
        date: null,
      },
      {
        title: "example.test/acme/retry/jitter",
        url: "https://pkg.go.dev/example.test/acme/retry/jitter",
        snippet: "Package jitter adds random delay. Module example.test/acme/retry@v1.4.2, imported by 1 package.",
        date: null,
      },
      { title: "example.test/acme/bare", url: "https://pkg.go.dev/example.test/acme/bare", snippet: "", date: null },
    ]);
  });

  // synthetic: items the service never sends (no path, a path with a space, wrong types)
  test("items without a usable package path, and values of the wrong type, are dropped", () => {
    const junk = [null, 5, "x", [1], {}, { packagePath: 7 }, { packagePath: "" }, { packagePath: "has space" }];
    const raw = parsePkgGoResults({ items: [...junk, { packagePath: "example.test/ok", synopsis: 3, modulePath: 4, version: [], importedByCounts: "many" }] }, 8)!;
    expect(raw).toEqual([{ title: "example.test/ok", url: "https://pkg.go.dev/example.test/ok", snippet: "", date: null }]);
    expect(parsePkgGoResults({ items: [{ packagePath: "a/b", importedByCounts: null }, { packagePath: "c/d", importedByCounts: { packages: "9" } }] }, 8)!.map((r) => r.snippet)).toEqual(["", ""]);
  });

  // synthetic: bodies that are not a search answer, and an empty array, which the service does not send for no match (it sends null)
  test("a body without an items array is not a result", () => {
    for (const body of [null, {}, { items: "x" }, [], "x", { message: "boom" }]) expect(parsePkgGoResults(body, 8)).toBeNull();
    expect(parsePkgGoResults({ items: [] }, 8)).toEqual([]);
  });
});

describe("createPkgGo", () => {
  test("a specialist for Go code queries, keyless", () => {
    const backend = createPkgGo();
    expect(backend).toMatchObject({ id: "pkg-go", family: "pkg-go", specialties: ["code"], general: false, semanticOnly: false, quality: null, budget: { type: "unmetered" } });
    expect(backend.enabled()).toBe(true);
    const fits = (query: string) => backend.fit!({ ...REQUEST, query }, { kind: "code", exact: false, recencyDays: null, chinese: false });
    for (const q of ["golang retry with backoff", "go library for hedged http requests", "structured logging in go", "go module proxy setup"]) expect(fits(q)).toBe(true);
    for (const q of ["places to go in kyoto", "go to definition shortcut vscode", "python retry library with backoff"]) expect(fits(q)).toBe(false);
  });

  test("a recorded answer becomes hits from the stable route, with no credentials", async () => {
    const replayed = replay(RECORDED);
    const out = await createPkgGo(replayed.fetchImpl).search(request(RECORDED.input), signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    expect(out.hits.map((h) => [h.title, h.url, h.date, h.backend])).toEqual(PATHS.slice(0, 5).map((path) => [path, `https://pkg.go.dev/${path}`, null, "pkg-go"]));
    expect(out.hits[1]!.snippet).toBe("Module github.com/lovego/goa@v0.4.8, imported by 31 packages.");
    expect(replayed.calls.map((c) => c.url)).toEqual([RECORDED.exchanges[0]!.request.url]);
    expect(Object.keys(replayed.calls[0]!.headers).sort()).toEqual(["accept", "user-agent"]);
  });

  // guessed (not recorded): the stable route answered 200 when recorded; the 404 that sends the adapter to /v1beta follows
  // https://go.dev/blog/pkgsite-api, which put the routes under /v1beta
  test("a 404 on the stable route falls back to /v1beta once", async () => {
    const stub = stubFetch((req) => (new URL(req.url).pathname === "/v1/search" ? new Response('{"message":"not found"}', { status: 404 }) : responseOf(RECORDED.exchanges[0]!)));
    const out = await createPkgGo(stub.fetchImpl).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "hits" });
    expect(stub.calls.map((c) => new URL(c.url).pathname)).toEqual(["/v1/search", "/v1beta/search"]);
    expect(new URL(stub.calls[1]!.url).search).toBe(new URL(stub.calls[0]!.url).search);
  });

  // guessed (not recorded): a 404 on both routes, https://pkg.go.dev/v1/api (errors are JSON with a message)
  test("a 404 on both routes is about the request", async () => {
    const stub = stubFetch(() => new Response('{"message":"not found"}', { status: 404 }));
    expect(await createPkgGo(stub.fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "rejected" });
    expect(stub.calls).toHaveLength(2);
  });

  // guessed (not recorded): the statuses follow https://pkg.go.dev/v1/api; a network error is synthetic
  test("no other status and no network error is retried on the beta route", async () => {
    for (const status of [400, 429, 500, 503]) {
      const stub = stubFetch(() => new Response("{}", { status }));
      await createPkgGo(stub.fetchImpl).search(REQUEST, signal);
      expect(stub.calls).toHaveLength(1);
    }
    const calls: string[] = [];
    const broken = (async (url: string) => {
      calls.push(url);
      throw new Error("boom");
    }) as unknown as typeof fetch;
    expect(await createPkgGo(broken).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
    expect(calls).toHaveLength(1);
  });

  // guessed (not recorded): the 429 with retry-after and the JSON error messages follow https://pkg.go.dev/v1/api
  test("each error maps by the generic rules", async () => {
    const run = (response: () => Response) => createPkgGo(stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => new Response('{"message":"too many"}', { status: 429, headers: { "retry-after": "2" } }))).toMatchObject({ type: "throttled", retryAfterMs: 2000 });
    expect(await run(() => new Response('{"message":"bad"}', { status: 400 }))).toMatchObject({ type: "rejected" });
    expect(await run(() => new Response("oops", { status: 500 }))).toMatchObject({ type: "failed", transient: true });
  });

  // synthetic: an empty items array, which the service does not send for no match (the recorded answer has items null)
  test("an empty items array is empty", async () => {
    expect(await createPkgGo(stubFetch(() => json({ items: [] })).fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
  });

  test("a site that is not pkg.go.dev is empty, and pkg.go.dev keeps the recorded hits", async () => {
    const other = replay(RECORDED);
    expect(await createPkgGo(other.fetchImpl).search({ ...request(RECORDED.input), site: "github.com" }, signal)).toEqual({ type: "empty" });
    const same = replay(RECORDED);
    expect(await createPkgGo(same.fetchImpl).search({ ...request(RECORDED.input), site: "pkg.go.dev" }, signal)).toMatchObject({ type: "hits" });
  });

  test("the service's answer to a query nothing matches (items null, total 0) is empty, not a failure", async () => {
    const fixture = loadFixture(import.meta.dir, "pkg-go", "no-results");
    const body = fixture.exchanges[0]!.response.body;
    expect(fixture.exchanges[0]!.response.status).toBe(200);
    expect("json" in body && body.json).toEqual({ items: null, total: 0 });
    const { fetchImpl, calls } = replay(fixture);
    expect(await createPkgGo(fetchImpl).search({ ...REQUEST, query: fixture.input }, signal)).toEqual({ type: "empty" });
    expect(calls).toHaveLength(1);
  });

  // synthetic: answers that are not a search answer: a page, a message object, an array of junk
  test("malformed bodies are transient failures", async () => {
    const run = (response: () => Response) => createPkgGo(stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => new Response("<html>"))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => json({ message: "x" }))).toMatchObject({ type: "failed", transient: true, detail: "unexpected result shape" });
    expect(await run(() => json({ items: [null, 5, "x"] }))).toEqual({ type: "empty" });
  });
});
