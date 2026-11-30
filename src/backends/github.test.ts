import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { createGithub, createGithubIssues, githubFailure, githubIssueText, githubRepoText, githubUrl, parseGithubResults } from "./github.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const NOW = 1_700_000_000_000;
const TOKEN = "test-key-000";

const REPOS = {
  total_count: 3,
  incomplete_results: false,
  items: [
    { full_name: "acme/tomlkit", html_url: "https://github.com/acme/tomlkit", description: "A fast TOML parser", stargazers_count: 4210, language: "Rust", pushed_at: "2026-10-03T08:00:00Z", updated_at: "2026-10-04T08:00:00Z" },
    { full_name: "acme/bare", html_url: "https://github.com/acme/bare", description: null, stargazers_count: null, language: null, pushed_at: null, updated_at: "2026-01-02T00:00:00Z" },
    { full_name: "acme/no-url", description: "x" },
  ],
};

const ISSUES = {
  total_count: 3,
  items: [
    {
      title: "Crash: cannot read properties of undefined",
      html_url: "https://github.com/acme/widgets/issues/17",
      repository_url: "https://api.github.com/repos/acme/widgets",
      state: "closed",
      comments: 4,
      body: "Steps:\r\n1. open the page\n\n```\nTypeError: x\n```\n" + "padding ".repeat(80),
      updated_at: "2026-09-01T12:00:00Z",
    },
    { title: "A pull request", html_url: "https://github.com/acme/widgets/pull/18", pull_request: { url: "x" }, state: "open", updated_at: "2026-09-02T00:00:00Z" },
    { title: "Minimal", html_url: "https://github.com/acme/other/issues/1", state: "open", comments: 1, body: null, updated_at: "2026-09-03T00:00:00Z" },
  ],
};

function reply(status: number, text: string, headers: Record<string, string> = {}) {
  return { type: "reply" as const, status, headers: new Headers(headers), text };
}

describe("githubRepoText", () => {
  test("drops the words that state the intent and keeps the subject", () => {
    expect(githubRepoText("open source rust crate for parsing toml")).toBe("rust parsing toml");
    expect(githubRepoText("github go library for hedged http requests")).toBe("go hedged http requests");
    expect(githubRepoText("best python package for pdf parsing")).toBe("python pdf parsing");
    expect(githubRepoText("a cli for jq-like yaml queries")).toBe("jq-like yaml queries");
    expect(githubRepoText("tool to convert markdown to pdf")).toBe("convert markdown pdf");
    expect(githubRepoText("implementation of raft in rust")).toBe("raft rust");
    expect(githubRepoText("looking for an open-source framework for tokio tracing")).toBe("tokio tracing");
  });

  test("a word that is also part of the subject stays", () => {
    expect(githubRepoText("rust cli argument parser")).toBe("rust cli argument parser");
    expect(githubRepoText("source map parser")).toBe("source map parser");
    expect(githubRepoText("open telemetry collector")).toBe("open telemetry collector");
  });

  test("keeps quoted phrases and qualifiers the caller wrote", () => {
    expect(githubRepoText('"rate limiter" go library')).toBe('"rate limiter" go');
    expect(githubRepoText("language:rust toml parser")).toBe("language:rust toml parser");
    expect(githubRepoText("topic:cli stars:>100 rust")).toBe("topic:cli stars:>100 rust");
  });

  test("when only intent words are left, the query is not emptied", () => {
    expect(githubRepoText("open source library")).toBe("library");
    expect(githubRepoText("github repository")).toBe("github repository");
  });

  test("at most six search words", () => {
    expect(githubRepoText("alpha beta gamma delta epsilon zeta eta theta").split(" ")).toHaveLength(6);
  });

  test("Chinese intent words that stand alone are dropped", () => {
    expect(githubRepoText("开源 中文分词 库")).toBe("中文分词");
  });
});

describe("githubIssueText", () => {
  test("an error text keeps its words and loses punctuation that GitHub would read as syntax", () => {
    expect(githubIssueText("TypeError: Cannot read properties of undefined (reading 'map')")).toBe("TypeError Cannot read properties undefined reading map");
    expect(githubIssueText("npm ERR! code ERESOLVE unable to resolve dependency tree")).toBe("npm ERR code ERESOLVE unable resolve dependency tree");
    expect(githubIssueText("don't panic: index out of range [3] with length 3")).toBe("don't panic index out range 3 length 3");
  });

  test("AND, OR and NOT cannot reach the query as operators", () => {
    expect(githubIssueText("connect ECONNREFUSED AND retry OR fail NOT now")).toBe("connect ECONNREFUSED retry fail now");
  });

  test("colons that are not qualifiers do not make a qualifier", () => {
    expect(githubIssueText("error:0308010C:digital envelope routines::unsupported")).toBe("error 0308010C digital envelope routines unsupported");
    expect(githubIssueText("state:open is:issue crash")).toBe("state:open is:issue crash");
  });

  test("a stray quote is dropped, a balanced one stays a phrase", () => {
    expect(githubIssueText('foo "bar')).toBe("foo bar");
    expect(githubIssueText('failed with "no such file or directory" in build')).toBe('failed "no such file or directory" build');
  });

  test("a long trace is cut to eight words and stays within 256 characters", () => {
    const trace = Array.from({ length: 40 }, (_, i) => `frame${i}`).join(" ");
    expect(githubIssueText(trace).split(" ")).toHaveLength(8);
    const long = `${"x".repeat(200)} ${"y".repeat(100)}`;
    expect(githubIssueText(long)).toBe("x".repeat(200));
    expect(githubIssueText("z".repeat(400))).toBe("z".repeat(256));
    expect(githubIssueText(`"${"q".repeat(300)}"`)).toBe("q".repeat(256));
  });

  test("a query of punctuation only has no words", () => {
    expect(githubIssueText("!!! ???")).toBe("");
  });
});

describe("githubUrl", () => {
  test("repositories: shaped words, page size, a push-date floor", () => {
    const url = new URL(githubUrl("repositories", { ...REQUEST, query: "open source rust crate for parsing toml", after: "2026-01-01", maxResults: 5 }));
    expect(url.origin + url.pathname).toBe("https://api.github.com/search/repositories");
    expect(url.searchParams.get("q")).toBe("rust parsing toml pushed:>=2026-01-01");
    expect(url.searchParams.get("per_page")).toBe("10");
    expect(new URL(githubUrl("repositories", { ...REQUEST, query: "rust toml" })).searchParams.get("q")).toBe("rust toml");
  });

  test("issues: is:issue after the cut, an update-date floor", () => {
    const url = new URL(githubUrl("issues", { ...REQUEST, query: "TypeError: x is undefined", after: "2026-02-03", maxResults: 20 }));
    expect(url.origin + url.pathname).toBe("https://api.github.com/search/issues");
    expect(url.searchParams.get("q")).toBe("TypeError x undefined is:issue updated:>=2026-02-03");
    expect(url.searchParams.get("per_page")).toBe("40");
    expect(new URL(githubUrl("issues", { ...REQUEST, query: "x".repeat(400), maxResults: 20 })).searchParams.get("q")).toBe(`${"x".repeat(256)} is:issue`);
  });

  test("the query is encoded as one parameter", () => {
    const raw = githubUrl("issues", { ...REQUEST, query: "a&b=c #d" });
    expect(new URL(raw).searchParams.get("q")).toBe("a&b=c #d is:issue");
    expect([...new URL(raw).searchParams.keys()]).toEqual(["q", "per_page"]);
  });
});

describe("parseGithubResults", () => {
  test("repositories: title, link, stars, language, last push", () => {
    const raw = parseGithubResults("repositories", REPOS, 8)!;
    expect(raw[0]).toEqual({
      title: "acme/tomlkit",
      url: "https://github.com/acme/tomlkit",
      snippet: "4210 stars, Rust, last push 2026-10-03. A fast TOML parser",
      date: "2026-10-03T08:00:00Z",
    });
    expect(raw[1]).toMatchObject({ snippet: "last push 2026-01-02.", date: "2026-01-02T00:00:00Z" });
  });

  test("issues: repository in the title, state and comments, a short body, no pull requests", () => {
    const raw = parseGithubResults("issues", ISSUES, 8)!;
    expect(raw).toHaveLength(2);
    expect(raw[0]).toMatchObject({ title: "acme/widgets: Crash: cannot read properties of undefined", url: "https://github.com/acme/widgets/issues/17", date: "2026-09-01T12:00:00Z" });
    expect(raw[0]!.snippet as string).toStartWith("closed, 4 comments. Steps: 1. open the page");
    expect((raw[0]!.snippet as string).length).toBeLessThan(340);
    expect(raw[1]).toMatchObject({ title: "Minimal", snippet: "open, 1 comment." });
  });

  test("elements that are not objects are dropped, the shape check is strict", () => {
    expect(parseGithubResults("repositories", { items: [null, 5, "x", [], REPOS.items[0]] }, 8)).toHaveLength(1);
    expect(parseGithubResults("issues", { items: [null, ISSUES.items[2]] }, 8)).toHaveLength(1);
    for (const body of [null, {}, { items: "x" }, [], "x"]) expect(parseGithubResults("repositories", body, 8)).toBeNull();
  });
});

describe("githubFailure", () => {
  test("a primary limit waits until x-ratelimit-reset, for a 403 and for a 429", () => {
    const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 + 42) };
    expect(githubFailure(reply(403, '{"message":"API rate limit exceeded for 203.0.113.9."}', headers), NOW)).toMatchObject({ type: "throttled", retryAfterMs: 42_000 });
    expect(githubFailure(reply(429, "slow", headers), NOW)).toMatchObject({ type: "throttled", retryAfterMs: 42_000 });
  });

  test("a reset time that has passed, or none, leaves the wait to the cooldown ladder", () => {
    expect(githubFailure(reply(403, "x", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1000 - 5) }), NOW)).toMatchObject({ type: "throttled", retryAfterMs: null });
    expect(githubFailure(reply(403, "x", { "x-ratelimit-remaining": "0" }), NOW)).toMatchObject({ type: "throttled", retryAfterMs: null });
  });

  test("a secondary limit waits retry-after, else 60 s", () => {
    const text = '{"message":"You have exceeded a secondary rate limit. Please wait a few minutes before you try again."}';
    expect(githubFailure(reply(403, text, { "retry-after": "120", "x-ratelimit-remaining": "17" }), NOW)).toMatchObject({ type: "throttled", retryAfterMs: 120_000 });
    expect(githubFailure(reply(429, text), NOW)).toMatchObject({ type: "throttled", retryAfterMs: 60_000 });
  });

  test("other 403 and 429 replies, and every other status, are left to the generic rules", () => {
    expect(githubFailure(reply(403, '{"message":"Forbidden"}', { "x-ratelimit-remaining": "9" }), NOW)).toBeNull();
    expect(githubFailure(reply(429, "x"), NOW)).toBeNull();
    expect(githubFailure(reply(422, "secondary rate limit", { "x-ratelimit-remaining": "0" }), NOW)).toBeNull();
    expect(githubFailure(reply(503, "x", { "x-ratelimit-remaining": "0" }), NOW)).toBeNull();
  });
});

describe("createGithub", () => {
  test("a specialist for code that fits the queries that ask for a project", () => {
    const backend = createGithub();
    expect(backend).toMatchObject({ id: "github", family: "github", specialties: ["code"], general: false, semanticOnly: false, quality: null, budget: { type: "unmetered" } });
    expect(backend.enabled()).toBe(true);
    const fits = (query: string) => backend.fit!({ ...REQUEST, query }, { kind: "code", exact: false, recencyDays: null, chinese: false });
    for (const q of ["open source rust crate for parsing toml", "github go library for hedged http requests", "python package for pdf parsing", "a cli for jq-like yaml queries", "开源中文分词库对比"]) {
      expect(fits(q)).toBe(true);
    }
    for (const q of ["how to configure nginx reverse proxy", "error: linker `cc` not found rust", "useEffect cleanup function"]) {
      expect(fits(q)).toBe(false);
    }
  });

  test("sends the API version and no authorization without a token", async () => {
    const stub = stubFetch(() => json(REPOS));
    const out = await createGithub(() => undefined, stub.fetchImpl).search({ ...REQUEST, query: "rust toml parser" }, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "github", title: "acme/tomlkit", date: "2026-10-03" }, { backend: "github" }] });
    expect(stub.calls[0]!.headers).toMatchObject({ accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10", "user-agent": "search-router/0.1.0" });
    expect(stub.calls[0]!.headers.authorization).toBeUndefined();
  });

  test("a token is sent as a bearer and is read at every call", async () => {
    let token: string | undefined;
    const stub = stubFetch(() => json(REPOS));
    const backend = createGithub(() => token, stub.fetchImpl);
    await backend.search(REQUEST, signal);
    token = TOKEN;
    await backend.search(REQUEST, signal);
    token = "";
    await backend.search(REQUEST, signal);
    expect(stub.calls.map((c) => c.headers.authorization)).toEqual([undefined, `Bearer ${TOKEN}`, undefined]);
    expect(stub.calls.every((c) => !c.url.includes(TOKEN))).toBe(true);
  });

  test("empty results, and `site` outside github.com, are empty", async () => {
    const stub = stubFetch(() => json({ total_count: 0, items: [] }));
    expect(await createGithub(() => undefined, stub.fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
    const full = stubFetch(() => json(REPOS));
    expect(await createGithub(() => undefined, full.fetchImpl).search({ ...REQUEST, site: "gitlab.com" }, signal)).toEqual({ type: "empty" });
    expect(await createGithub(() => undefined, full.fetchImpl).search({ ...REQUEST, site: "github.com" }, signal)).toMatchObject({ type: "hits" });
  });

  test("a query with no search words is rejected without a request", async () => {
    const stub = stubFetch(() => json(REPOS));
    expect(await createGithub(() => undefined, stub.fetchImpl).search({ ...REQUEST, query: "?!" }, signal)).toMatchObject({ type: "rejected" });
    expect(stub.calls).toHaveLength(0);
  });

  test("every documented error becomes its outcome", async () => {
    const run = (response: () => Response) => createGithub(() => undefined, stubFetch(response).fetchImpl).search(REQUEST, signal);
    const reset = String(Math.floor(Date.now() / 1000) + 30);
    const primary = await run(() => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } }));
    expect(primary).toMatchObject({ type: "throttled" });
    expect(primary.type === "throttled" && primary.retryAfterMs! > 25_000 && primary.retryAfterMs! <= 30_000).toBe(true);
    expect(await run(() => new Response('{"message":"secondary rate limit"}', { status: 429, headers: { "retry-after": "90" } }))).toMatchObject({ type: "throttled", retryAfterMs: 90_000 });
    expect(await run(() => new Response('{"message":"secondary rate limit"}', { status: 403 }))).toMatchObject({ type: "throttled", retryAfterMs: 60_000 });
    expect(await run(() => new Response('{"message":"Validation Failed"}', { status: 422 }))).toMatchObject({ type: "rejected" });
    expect(await run(() => new Response("{}", { status: 429 }))).toMatchObject({ type: "throttled" });
    expect(await run(() => new Response("{}", { status: 401 }))).toMatchObject({ type: "failed", transient: false });
    expect(await run(() => new Response("{}", { status: 503 }))).toMatchObject({ type: "failed", transient: true });
  });

  test("malformed bodies are transient failures", async () => {
    const run = (response: () => Response) => createGithub(() => undefined, stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => new Response("<html>"))).toMatchObject({ type: "failed", transient: true });
    expect(await run(() => json({ message: "ok?" }))).toMatchObject({ type: "failed", transient: true, detail: "unexpected result shape" });
    expect(await run(() => json({ items: [null, 5, "x", [], {}] }))).toEqual({ type: "empty" });
  });
});

describe("createGithubIssues", () => {
  test("a specialist for errors that shares the GitHub family and has no fit", () => {
    const backend = createGithubIssues();
    expect(backend).toMatchObject({ id: "github-issues", family: "github", specialties: ["error"], general: false, semanticOnly: false, quality: null, budget: { type: "unmetered" } });
    expect(backend.fit).toBeUndefined();
    expect(backend.enabled()).toBe(true);
  });

  test("searches issues with the same headers, keyless", async () => {
    const stub = stubFetch(() => json(ISSUES));
    const out = await createGithubIssues(() => undefined, stub.fetchImpl).search({ ...REQUEST, query: "TypeError: Cannot read properties of undefined" }, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "github-issues", date: "2026-09-01" }, { title: "Minimal" }] });
    const url = new URL(stub.calls[0]!.url);
    expect(url.pathname).toBe("/search/issues");
    expect(url.searchParams.get("q")).toBe("TypeError Cannot read properties undefined is:issue");
    expect(stub.calls[0]!.headers).toMatchObject({ accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10" });
    expect(stub.calls[0]!.headers.authorization).toBeUndefined();
  });

  test("a token is sent as a bearer", async () => {
    const stub = stubFetch(() => json(ISSUES));
    await createGithubIssues(() => TOKEN, stub.fetchImpl).search(REQUEST, signal);
    expect(stub.calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  test("an issue search that GitHub refuses without a token is a failure that is not transient", async () => {
    const out = await createGithubIssues(() => undefined, stubFetch(() => new Response('{"message":"Requires authentication"}', { status: 401 })).fetchImpl).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "failed", transient: false });
  });

  test("rate limits and validation errors map as for repositories", async () => {
    const run = (response: () => Response) => createGithubIssues(() => undefined, stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" } }))).toMatchObject({ type: "throttled", retryAfterMs: null });
    expect(await run(() => new Response("{}", { status: 422 }))).toMatchObject({ type: "rejected" });
    expect(await run(() => json({ items: [] }))).toEqual({ type: "empty" });
    expect(await run(() => json([]))).toMatchObject({ type: "failed", transient: true });
  });
});
