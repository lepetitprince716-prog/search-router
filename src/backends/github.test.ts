import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { type Fixture, loadFixture, replay, responseOf } from "./fixtures/fixture.ts";
import { request } from "./fixtures/subjects.ts";
import { createGithub, createGithubIssues, githubFailure, githubIssueText, githubRepoText, githubUrl, parseGithubResults } from "./github.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const NOW = 1_700_000_000_000;
const TOKEN = "test-key-000";
const REPO_SEARCH = loadFixture(import.meta.dir, "github", "search");
const REPO_NONE = loadFixture(import.meta.dir, "github", "no-results");
const UNKNOWN_USER = loadFixture(import.meta.dir, "github", "unknown-user");
const ISSUE_SEARCH = loadFixture(import.meta.dir, "github-issues", "search");
const bodyOf = (fixture: Fixture): unknown => (fixture.exchanges[0]!.response.body as { json: unknown }).json;
const REAL_REPOS = bodyOf(REPO_SEARCH);
const REAL_ISSUES = bodyOf(ISSUE_SEARCH);

// synthetic: repositories with the fields the service leaves null or out (stars, language, description, push date, link),
// which none of the ten recorded repositories does
const HANDWRITTEN_REPOS = {
  total_count: 3,
  incomplete_results: false,
  items: [
    { full_name: "acme/tomlkit", html_url: "https://github.com/acme/tomlkit", description: "A fast TOML parser", stargazers_count: 4210, language: "Rust", pushed_at: "2026-10-03T08:00:00Z", updated_at: "2026-10-04T08:00:00Z" },
    { full_name: "acme/bare", html_url: "https://github.com/acme/bare", description: null, stargazers_count: null, language: null, pushed_at: null, updated_at: "2026-01-02T00:00:00Z" },
    { full_name: "acme/no-url", description: "x" },
  ],
};

// synthetic: a pull request among the issues, a closed issue with four comments and a long body with line breaks, and one with
// no repository link and no body; the recorded issues are all open, hold no pull request and each has a body and a repository link
const HANDWRITTEN_ISSUES = {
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
    expect(githubRepoText("开源中文分词库")).toBe("中文分词库");
    expect(githubRepoText("python 开源 异步爬虫 框架")).toBe("python 异步爬虫");
    expect(githubRepoText("在 GitHub 找一个 vue 仿网易云音乐")).toBe("vue 仿网易云音乐");
    expect(githubRepoText('"中文分词" github')).toBe('"中文分词"');
  });

  test("strips exclusion and comparison clauses and keeps named projects in English and Chinese", () => {
    expect(githubRepoText("Where is the upstream GitHub repository for DuckDB itself, not the Python client?")).toBe("DuckDB");
    expect(githubRepoText("Please point me to pandoc's upstream GitHub repository, not a collection of filters.")).toBe("pandoc");
    expect(githubRepoText("Please give me the upstream GitHub repository of rclone, rather than a graphical frontend.")).toBe("rclone");
    expect(githubRepoText("Find the original GitHub repository of llama.cpp, not a language binding or model download.")).toBe("llama.cpp");
    expect(githubRepoText("Which GitHub repo is upstream for fzf itself rather than fzf.vim?")).toBe("fzf");
    expect(githubRepoText("For a comparison with ccache, which GitHub repository is the upstream for sccache?")).toBe("sccache");
    expect(githubRepoText("Between Homebrew and MacPorts, I need the GitHub upstream for the Homebrew package manager itself, not the formula collection.")).toBe("Homebrew manager");
    expect(githubRepoText("请找 OpenColorIO 的 GitHub 上游仓库，不要软件集成插件。")).toBe("OpenColorIO");
    expect(githubRepoText("请找OpenColorIO的GitHub上游仓库")).toBe("OpenColorIO");
    expect(githubRepoText("不是 OpenEXR，想找 OpenImageIO 的 GitHub 仓库")).toBe("OpenImageIO");
    expect(githubRepoText("OpenEXR 在 GitHub 上的官方源码仓库是哪个？要格式实现本身。")).toBe("OpenEXR");
    expect(githubRepoText("我在比较 Arrow 和 Polars，想找的是 Polars 自身的 GitHub 主仓库。")).toBe("Polars");
    expect(githubRepoText("我在对照 VS Code，想找 Zed 编辑器的 GitHub 官方仓库。")).toBe("Zed");
    expect(githubRepoText("在 GitHub 哪个仓库维护 bat 命令？不是 Windows 的批处理脚本。")).toBe("bat");
    expect(githubRepoText("想找 Astral 开发的 uv 工具，在 GitHub 的官方仓库。")).toBe("Astral uv");
    expect(githubRepoText("duckdb github repo")).toBe("duckdb");
    expect(githubRepoText("sharkdp/bat")).toBe("sharkdp/bat");
    expect(githubRepoText("not found repo")).not.toBe("");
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

  test("builds the requests the service answered when they were recorded", () => {
    expect(githubUrl("repositories", request(REPO_SEARCH.input))).toBe(REPO_SEARCH.exchanges[0]!.request.url);
    expect(githubUrl("repositories", request(REPO_NONE.input))).toBe(REPO_NONE.exchanges[0]!.request.url);
    expect(githubUrl("repositories", request(UNKNOWN_USER.input))).toBe(UNKNOWN_USER.exchanges[0]!.request.url);
    expect(githubUrl("issues", request(ISSUE_SEARCH.input))).toBe(ISSUE_SEARCH.exchanges[0]!.request.url);
  });
});

describe("parseGithubResults", () => {
  test("recorded repositories: title, link, stars, language, last push", () => {
    const raw = parseGithubResults("repositories", REAL_REPOS, 8)!;
    const titles = ["monoio-rs/monoio", "smol-rs/smol", "rustls/tokio-rustls", "sparckles/Robyn", "NVIDIA/cuda-rust", "actix/actix-net", "compio-rs/compio", "PyO3/pyo3-async-runtimes", "apache/asyncband", "FutureSDR/FutureSDR"];
    expect(raw.map((r) => r.title)).toEqual(titles);
    expect(raw.map((r) => r.url)).toEqual(titles.map((title) => `https://github.com/${title}`));
    expect(raw[0]).toEqual({
      title: "monoio-rs/monoio",
      url: "https://github.com/monoio-rs/monoio",
      snippet: "5146 stars, Rust, last push 2026-10-16. Rust async runtime based on io-uring.",
      date: "2026-10-16T08:48:43Z",
    });
    // a Python framework among the Rust runtimes keeps its own language
    expect(raw[3]).toMatchObject({ snippet: "7427 stars, Python, last push 2026-11-23. Robyn is a Super Fast Async Python Web Framework with a Rust runtime.", date: "2026-11-23T18:36:07Z" });
    expect(raw[9]).toMatchObject({ snippet: "493 stars, Rust, last push 2026-10-20. An Async SDR Runtime for Heterogeneous Architectures" });
  });

  test("repositories with no stars, language, description or push date keep what they have", () => {
    const raw = parseGithubResults("repositories", HANDWRITTEN_REPOS, 8)!;
    expect(raw[0]).toEqual({
      title: "acme/tomlkit",
      url: "https://github.com/acme/tomlkit",
      snippet: "4210 stars, Rust, last push 2026-10-03. A fast TOML parser",
      date: "2026-10-03T08:00:00Z",
    });
    expect(raw[1]).toMatchObject({ snippet: "last push 2026-01-02.", date: "2026-01-02T00:00:00Z" });
  });

  test("recorded issues: repository in the title, state and comments, a short body", () => {
    const raw = parseGithubResults("issues", REAL_ISSUES, 8)!;
    expect(raw).toHaveLength(10);
    expect(raw[0]).toMatchObject({
      title: "exercism/website: TypeError: Cannot read properties of undefined (reading 'nodeName')",
      url: "https://github.com/exercism/website/issues/13476",
      date: "2026-12-07T18:20:59Z",
    });
    expect(raw.map((r) => String(r.title).split(": ")[0])).toEqual(["exercism/website", "z-erp/zerp-reports", "z-erp/zerp-reports", "kromby/Hress.Org", "exercism/website", "exercism/website", "elastic/Elastiflix", "jaetill/game-night-pwa", "z-erp/zerp-reports", "yujii0/sentry-test"]);
    // the body is cut to 300 characters after the state and the comment count, with its line breaks folded
    expect(raw[0]!.snippet as string).toStartWith("open, 0 comments. ## Error ``` Cannot read properties of undefined (reading 'nodeName') ``` ## Stack trace ```");
    expect((raw[0]!.snippet as string).length).toBe("open, 0 comments. ".length + 300);
    expect(raw[0]!.snippet as string).toEndWith("…");
    // the one issue with a single comment
    expect(raw[7]).toMatchObject({ title: "jaetill/game-night-pwa: TypeError: Cannot read properties of undefined (reading 'split')", date: "2026-12-02T23:42:59Z" });
    expect(raw[7]!.snippet as string).toStartWith("open, 1 comment. ");
  });

  test("issues: a pull request is not an issue, and a closed one with a long body, or none, is read", () => {
    const raw = parseGithubResults("issues", HANDWRITTEN_ISSUES, 8)!;
    expect(raw).toHaveLength(2);
    expect(raw[0]).toMatchObject({ title: "acme/widgets: Crash: cannot read properties of undefined", url: "https://github.com/acme/widgets/issues/17", date: "2026-09-01T12:00:00Z" });
    expect(raw[0]!.snippet as string).toStartWith("closed, 4 comments. Steps: 1. open the page");
    expect((raw[0]!.snippet as string).length).toBeLessThan(340);
    expect(raw[1]).toMatchObject({ title: "Minimal", snippet: "open, 1 comment." });
  });

  // synthetic: elements that are no objects, and bodies that are no search answer
  test("elements that are not objects are dropped, the shape check is strict", () => {
    expect(parseGithubResults("repositories", { items: [null, 5, "x", [], HANDWRITTEN_REPOS.items[0]] }, 8)).toHaveLength(1);
    expect(parseGithubResults("issues", { items: [null, HANDWRITTEN_ISSUES.items[2]] }, 8)).toHaveLength(1);
    for (const body of [null, {}, { items: "x" }, [], "x"]) expect(parseGithubResults("repositories", body, 8)).toBeNull();
  });

  // synthetic: a fork ranked ahead of its upstream; none of the ten recorded repositories is a fork
  test("repositories demote forks behind non-forks and label them unless demotion is disabled", () => {
    const withFork = {
      items: [
        { full_name: "mirror/sccache", html_url: "https://github.com/mirror/sccache", description: "Fork", stargazers_count: 900, language: "Rust", fork: true, pushed_at: "2026-10-01T00:00:00Z" },
        { full_name: "mozilla/sccache", html_url: "https://github.com/mozilla/sccache", description: "Upstream", stargazers_count: 13000, language: "Rust", fork: false, pushed_at: "2026-10-02T00:00:00Z" },
      ],
    };
    const demoted = parseGithubResults("repositories", withFork, 5)!;
    expect(demoted.map((h) => h.title)).toEqual(["mozilla/sccache", "mirror/sccache"]);
    expect(demoted[1]!.snippet).toBe("900 stars, Rust, fork, last push 2026-10-01. Fork");
    const keptOrder = parseGithubResults("repositories", withFork, 5, { demoteForks: false })!;
    expect(keptOrder.map((h) => h.title)).toEqual(["mirror/sccache", "mozilla/sccache"]);
  });
});

// guessed (not recorded): the 403 and 429 answers below follow https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
// and /troubleshooting-the-rest-api; no limit was hit while recording. The header names are the ones the recorded answers carry.
describe("githubFailure", () => {
  test("the reset header of a recorded answer is a unix time in seconds", () => {
    const { headers } = REPO_SEARCH.exchanges[0]!.response;
    expect(Object.keys(headers)).toEqual(expect.arrayContaining(["x-ratelimit-remaining", "x-ratelimit-reset"]));
    const reset = Number(headers["x-ratelimit-reset"]);
    expect(githubFailure(reply(403, "{}", { ...headers, "x-ratelimit-remaining": "0" }), (reset - 30) * 1000)).toMatchObject({ type: "throttled", retryAfterMs: 30_000 });
  });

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

  // synthetic: replies that are no rate limit, and a 422 or 503 whose text or headers look like one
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

  test("a recorded answer becomes hits; the API version is sent and no authorization without a token", async () => {
    const replayed = replay(REPO_SEARCH);
    const out = await createGithub(() => undefined, replayed.fetchImpl).search(request(REPO_SEARCH.input), signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    expect(out.hits.map((h) => [h.title, h.url, h.date, h.backend])).toEqual([
      ["monoio-rs/monoio", "https://github.com/monoio-rs/monoio", "2026-10-16", "github"],
      ["smol-rs/smol", "https://github.com/smol-rs/smol", "2026-10-26", "github"],
      ["rustls/tokio-rustls", "https://github.com/rustls/tokio-rustls", "2026-12-07", "github"],
      ["sparckles/Robyn", "https://github.com/sparckles/Robyn", "2026-11-23", "github"],
      ["NVIDIA/cuda-rust", "https://github.com/NVIDIA/cuda-rust", "2026-12-08", "github"],
    ]);
    expect(out.hits[0]!.snippet).toBe("5146 stars, Rust, last push 2026-10-16. Rust async runtime based on io-uring.");
    expect(replayed.calls.map((c) => c.url)).toEqual([REPO_SEARCH.exchanges[0]!.request.url]);
    expect(replayed.calls[0]!.headers).toMatchObject({ accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10", "user-agent": "search-router/0.1.0" });
    expect(replayed.calls[0]!.headers.authorization).toBeUndefined();
  });

  test("a token is sent as a bearer and is read at every call", async () => {
    let token: string | undefined;
    const stub = stubFetch(() => responseOf(REPO_SEARCH.exchanges[0]!));
    const backend = createGithub(() => token, stub.fetchImpl);
    await backend.search(REQUEST, signal);
    token = TOKEN;
    await backend.search(REQUEST, signal);
    token = "";
    await backend.search(REQUEST, signal);
    expect(stub.calls.map((c) => c.headers.authorization)).toEqual([undefined, `Bearer ${TOKEN}`, undefined]);
    expect(stub.calls.every((c) => !c.url.includes(TOKEN))).toBe(true);
  });

  test("the recorded empty answer is empty", async () => {
    const replayed = replay(REPO_NONE);
    expect(await createGithub(() => undefined, replayed.fetchImpl).search(request(REPO_NONE.input), signal)).toEqual({ type: "empty" });
    expect(replayed.calls.map((c) => c.url)).toEqual([REPO_NONE.exchanges[0]!.request.url]);
  });

  test("an answer asked for a `site` outside github.com is empty; github.com keeps its hits", async () => {
    const other = replay(REPO_SEARCH);
    expect(await createGithub(() => undefined, other.fetchImpl).search({ ...request(REPO_SEARCH.input), site: "gitlab.com" }, signal)).toEqual({ type: "empty" });
    const same = replay(REPO_SEARCH);
    expect(await createGithub(() => undefined, same.fetchImpl).search({ ...request(REPO_SEARCH.input), site: "github.com" }, signal)).toMatchObject({ type: "hits" });
  });

  // synthetic: a query of punctuation only, which the adapter refuses before any request
  test("a query with no search words is rejected without a request", async () => {
    const stub = stubFetch(() => responseOf(REPO_SEARCH.exchanges[0]!));
    expect(await createGithub(() => undefined, stub.fetchImpl).search({ ...REQUEST, query: "?!" }, signal)).toMatchObject({ type: "rejected" });
    expect(stub.calls).toHaveLength(0);
  });

  test("a recorded validation failure (422) is rejected", async () => {
    const replayed = replay(UNKNOWN_USER);
    const out = await createGithub(() => undefined, replayed.fetchImpl).search(request(UNKNOWN_USER.input), signal);
    expect(out).toMatchObject({ type: "rejected" });
    expect(out.type === "rejected" ? out.detail : "").toStartWith('HTTP 422: {"message":"Validation Failed","errors":[{"message":"The listed users and repositories cannot be searched');
  });

  // guessed (not recorded): the limit and status answers below follow the GitHub rate limit and troubleshooting pages named above
  test("every documented error becomes its outcome", async () => {
    const run = (response: () => Response) => createGithub(() => undefined, stubFetch(response).fetchImpl).search(REQUEST, signal);
    const reset = String(Math.floor(Date.now() / 1000) + 30);
    const primary = await run(() => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } }));
    expect(primary).toMatchObject({ type: "throttled" });
    expect(primary.type === "throttled" && primary.retryAfterMs! > 25_000 && primary.retryAfterMs! <= 30_000).toBe(true);
    expect(await run(() => new Response('{"message":"secondary rate limit"}', { status: 429, headers: { "retry-after": "90" } }))).toMatchObject({ type: "throttled", retryAfterMs: 90_000 });
    expect(await run(() => new Response('{"message":"secondary rate limit"}', { status: 403 }))).toMatchObject({ type: "throttled", retryAfterMs: 60_000 });
    expect(await run(() => new Response("{}", { status: 429 }))).toMatchObject({ type: "throttled" });
    expect(await run(() => new Response("{}", { status: 401 }))).toMatchObject({ type: "failed", transient: false });
    expect(await run(() => new Response("{}", { status: 503 }))).toMatchObject({ type: "failed", transient: true });
  });

  // synthetic: answers that are not a search answer: a page, a message object, an array of junk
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

  test("searches issues with the same headers; GitHub answers the keyless search", async () => {
    // recorded without a token: answered 200, with the lexical search
    expect(ISSUE_SEARCH.keys).toEqual([]);
    expect(ISSUE_SEARCH.exchanges[0]!.response.status).toBe(200);
    expect((REAL_ISSUES as { search_type: string }).search_type).toBe("lexical");
    const replayed = replay(ISSUE_SEARCH);
    const out = await createGithubIssues(() => undefined, replayed.fetchImpl).search(request(ISSUE_SEARCH.input), signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    expect(out.hits.map((h) => [h.title, h.url, h.date, h.backend])).toEqual([
      ["exercism/website: TypeError: Cannot read properties of undefined (reading 'nodeName')", "https://github.com/exercism/website/issues/13476", "2026-12-07", "github-issues"],
      ["z-erp/zerp-reports: TypeError: Cannot read properties of undefined (reading 'icon')", "https://github.com/z-erp/zerp-reports/issues/446", "2026-12-05", "github-issues"],
      ["z-erp/zerp-reports: TypeError: Cannot read properties of undefined (reading 'replace')", "https://github.com/z-erp/zerp-reports/issues/445", "2026-12-05", "github-issues"],
      ["kromby/Hress.Org: TypeError: Cannot read properties of undefined (reading 'posterPhoto')", "https://github.com/kromby/Hress.Org/issues/794", "2026-12-04", "github-issues"],
      ["exercism/website: TypeError: Cannot read properties of undefined (reading 'focus')", "https://github.com/exercism/website/issues/13378", "2026-12-06", "github-issues"],
    ]);
    expect(out.hits[0]!.snippet).toStartWith("open, 0 comments. ## Error ``` Cannot read properties of undefined (reading 'nodeName') ```");
    expect(replayed.calls.map((c) => c.url)).toEqual([ISSUE_SEARCH.exchanges[0]!.request.url]);
    const url = new URL(replayed.calls[0]!.url);
    expect(url.pathname).toBe("/search/issues");
    expect(url.searchParams.get("q")).toBe("TypeError Cannot read properties undefined is:issue");
    expect(replayed.calls[0]!.headers).toMatchObject({ accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10" });
    expect(replayed.calls[0]!.headers.authorization).toBeUndefined();
  });

  test("a token is sent as a bearer", async () => {
    const stub = stubFetch(() => responseOf(ISSUE_SEARCH.exchanges[0]!));
    await createGithubIssues(() => TOKEN, stub.fetchImpl).search(REQUEST, signal);
    expect(stub.calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  // guessed (not recorded): a 401 "Requires authentication" for an issue search without a token, as was believed before the search
  // was recorded. The recorded keyless issue search is answered 200 (see above and the github-issues search sample), so this test
  // only shows that a 401 from the service is a failure that is not transient.
  test("a 401 answer to an issue search is a failure that is not transient", async () => {
    const out = await createGithubIssues(() => undefined, stubFetch(() => new Response('{"message":"Requires authentication"}', { status: 401 })).fetchImpl).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "failed", transient: false });
  });

  // guessed (not recorded): the limit and validation answers follow the GitHub rate limit and troubleshooting pages named above;
  // the `{ items: [] }` and `[]` bodies are synthetic
  test("rate limits and validation errors map as for repositories", async () => {
    const run = (response: () => Response) => createGithubIssues(() => undefined, stubFetch(response).fetchImpl).search(REQUEST, signal);
    expect(await run(() => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" } }))).toMatchObject({ type: "throttled", retryAfterMs: null });
    expect(await run(() => new Response("{}", { status: 422 }))).toMatchObject({ type: "rejected" });
    expect(await run(() => json({ items: [] }))).toEqual({ type: "empty" });
    expect(await run(() => json([]))).toMatchObject({ type: "failed", transient: true });
  });
});
