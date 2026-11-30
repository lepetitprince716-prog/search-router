import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { createPkgGo, parsePkgGoResults, pkgGoUrl } from "./pkg-go.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;

const SEARCH = {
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
});

describe("parsePkgGoResults", () => {
  test("a hit per package with its synopsis, module version and import count; no dates", () => {
    const raw = parsePkgGoResults(SEARCH, 8)!;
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

  test("items without a usable package path, and values of the wrong type, are dropped", () => {
    const junk = [null, 5, "x", [1], {}, { packagePath: 7 }, { packagePath: "" }, { packagePath: "has space" }];
    const raw = parsePkgGoResults({ items: [...junk, { packagePath: "example.test/ok", synopsis: 3, modulePath: 4, version: [], importedByCounts: "many" }] }, 8)!;
    expect(raw).toEqual([{ title: "example.test/ok", url: "https://pkg.go.dev/example.test/ok", snippet: "", date: null }]);
    expect(parsePkgGoResults({ items: [{ packagePath: "a/b", importedByCounts: null }, { packagePath: "c/d", importedByCounts: { packages: "9" } }] }, 8)!.map((r) => r.snippet)).toEqual(["", ""]);
  });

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

  test("searches the stable route and sends no credentials", async () => {
    const stub = stubFetch(() => json(SEARCH));
    const out = await createPkgGo(stub.fetchImpl).search({ ...REQUEST, query: "golang retry" }, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "pkg-go", title: "example.test/acme/retry", date: null }, {}, {}] });
    expect(stub.calls).toHaveLength(1);
    expect(new URL(stub.calls[0]!.url).pathname).toBe("/v1/search");
    expect(Object.keys(stub.calls[0]!.headers).sort()).toEqual(["accept", "user-agent"]);
  });

  test("a 404 on the stable route falls back to /v1beta once", async () => {
    const stub = stubFetch((request) => (new URL(request.url).pathname === "/v1/search" ? new Response('{"message":"not found"}', { status: 404 }) : json(SEARCH)));
    const out = await createPkgGo(stub.fetchImpl).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "hits" });
    expect(stub.calls.map((c) => new URL(c.url).pathname)).toEqual(["/v1/search", "/v1beta/search"]);
    expect(new URL(stub.calls[1]!.url).search).toBe(new URL(stub.calls[0]!.url).search);
  });

  test("a 404 on both routes is about the request", async () => {
    const stub = stubFetch(() => new Response('{"message":"not found"}', { status: 404 }));
    expect(await createPkgGo(stub.fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "rejected" });
    expect(stub.calls).toHaveLength(2);
  });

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

  test("each error maps by the generic rules", async () => {
    const run = (response: () => Response) => createPkgGo(stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => new Response('{"message":"too many"}', { status: 429, headers: { "retry-after": "2" } }))).toMatchObject({ type: "throttled", retryAfterMs: 2000 });
    expect(await run(() => new Response('{"message":"bad"}', { status: 400 }))).toMatchObject({ type: "rejected" });
    expect(await run(() => new Response("oops", { status: 500 }))).toMatchObject({ type: "failed", transient: true });
  });

  test("empty results, and a site that is not pkg.go.dev, are empty", async () => {
    const stub = stubFetch(() => json({ items: [] }));
    expect(await createPkgGo(stub.fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
    const full = stubFetch(() => json(SEARCH));
    expect(await createPkgGo(full.fetchImpl).search({ ...REQUEST, site: "github.com" }, signal)).toEqual({ type: "empty" });
    expect(await createPkgGo(full.fetchImpl).search({ ...REQUEST, site: "pkg.go.dev" }, signal)).toMatchObject({ type: "hits" });
  });

  test("malformed bodies are transient failures", async () => {
    const run = (response: () => Response) => createPkgGo(stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => new Response("<html>"))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => json({ message: "x" }))).toMatchObject({ type: "failed", transient: true, detail: "unexpected result shape" });
    expect(await run(() => json({ items: [null, 5, "x"] }))).toEqual({ type: "empty" });
  });
});
