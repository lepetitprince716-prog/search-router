import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { loadFixture, replay } from "./fixtures/fixture.ts";
import { McpClient } from "./mcp.ts";
import { json, stubFetch, type RecordedRequest } from "./stub.ts";
import { createTavilyKeyless, MCP_HEADERS, MCP_URL, tavilyNotice } from "./tavily-keyless.ts";

const signal = new AbortController().signal;
const cap = loadFixture(import.meta.dir, "tavily-keyless", "quota-monthly-cap");
const found = loadFixture(import.meta.dir, "tavily-keyless", "search");

function toolReply(request: RecordedRequest, payload: unknown, isError = false): Response {
  const id = (request.body as { id: number }).id;
  return json({ jsonrpc: "2.0", id, result: { isError, content: [{ type: "text", text: JSON.stringify(payload) }] } });
}

function backend(payload: unknown, calls?: RecordedRequest[]) {
  const stub = stubFetch((request) => toolReply(request, payload));
  const keyless = createTavilyKeyless(new McpClient({ url: "https://x.test/mcp/", session: false, fetchImpl: stub.fetchImpl, headers: { "x-tavily-access-mode": "keyless" } }), () => 1_000_000);
  return { keyless, calls: calls ?? stub.calls, stub };
}

describe("tavily-keyless", () => {
  test("a recorded search is one stateless call and five hits, their RFC 1123 dates read as ISO days and their text cut at 500 characters", async () => {
    const { fetchImpl, calls } = replay(found);
    const keyless = createTavilyKeyless(new McpClient({ url: MCP_URL, session: false, fetchImpl, headers: MCP_HEADERS }), () => 1_000_000);
    const out = await keyless.search({ ...REQUEST, query: found.input, maxResults: 5 }, signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    expect(out.hits.map((h) => [h.title, h.url, h.date])).toEqual([
      ["How to Set Up SQLite with WAL Mode on Ubuntu", "https://oneuptime.com/blog/post/2026-03-02-how-to-set-up-sqlite-with-wal-mode-on-ubuntu/view", "2026-03-02"],
      ["Write-Ahead Logging - SQLite", "https://www.sqlite.org/wal.html", "2026-11-26"],
      ["How to enable WAL mode in SQLite", "https://devhints.io/sqlite-wal-mode", "2026-11-27"],
      ["SQLite WAL Mode: Patterns and Pitfalls for AI Agent Systems | Zylos Research", "https://zylos.ai/zh/research/2026-02-20-sqlite-wal-mode-ai-agent-systems", "2026-02-20"],
      ["SQLite WAL Mode: Write-Ahead Logging for Concurrency — sqlfmt", "https://www.sqlfmt.app/blog/sqlite-wal-mode-concurrency", "2026-11-02"],
    ]);
    expect(out.hits.every((h) => h.backend === "tavily-keyless")).toBe(true);
    // The second and third texts are 497 and 405 characters; their runs of whitespace collapse to single spaces. The others are cut at 500 with an ellipsis.
    expect(out.hits.map((h) => h.snippet.length)).toEqual([500, 430, 399, 500, 500]);
    expect(out.hits.map((h) => h.snippet.endsWith("…"))).toEqual([true, false, false, true, true]);
    expect(out.hits[0]!.snippet.startsWith("Write-Ahead Logging (WAL) flips this model")).toBe(true);
    expect(out.hits.some((h) => h.snippet.includes("\n"))).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: MCP_URL, method: "POST" });
    expect(calls[0]!.headers["x-tavily-access-mode"]).toBe("keyless");
    expect(calls[0]!.headers["mcp-session-id"]).toBeUndefined();
    expect((calls[0]!.body as { method: string; params: unknown }).method).toBe("tools/call");
    expect((calls[0]!.body as { params: unknown }).params).toEqual({ name: "tavily_search", arguments: { query: "sqlite wal mode", max_results: 5, include_published_date: true } });
    expect(calls[0]!.body).toEqual(found.exchanges[0]!.request.body);
  });

  test("the recorded per-IP cap notice is quota that resumes after retry_after_seconds", async () => {
    const { fetchImpl, calls } = replay(cap);
    const keyless = createTavilyKeyless(new McpClient({ url: MCP_URL, session: false, fetchImpl, headers: MCP_HEADERS }), () => 1_000_000);
    expect(await keyless.search({ ...REQUEST, query: cap.input, maxResults: 5 }, signal)).toEqual({
      type: "quota",
      resumeAt: 1_000_000 + 1_553_000,
      detail:
        "monthly_cap_reached_bonus_eligible: You reached the monthly keyless Tavily limit. To continue immediately, pay via x402 agentic payment (https://docs.tavily.com/documentation/machine-payments/x402) or",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers["x-tavily-access-mode"]).toBe("keyless");
    expect(calls[0]!.body).toEqual(cap.exchanges[0]!.request.body);
  });

  // guessed (not recorded): a cap notice without a retry hint and a rate-limit notice are assumed to look like the recorded one
  // (quota-monthly-cap), the only notice the service has been seen to send. synthetic: a code the adapter does not know, no code, a bare string.
  test("a cap notice without retry_after_seconds has no resumeAt; rate_limited is throttled", () => {
    expect(tavilyNotice({ code: "monthly_cap_reached", message: "m" }, 5)).toMatchObject({ type: "quota", resumeAt: null });
    expect(tavilyNotice({ code: "rate_limited", message: "Too many requests", retry_after_seconds: 12 }, 5)).toEqual({
      type: "throttled",
      retryAfterMs: 12_000,
      detail: "rate_limited: Too many requests",
    });
    expect(tavilyNotice({ code: "something_else", message: "m" }, 5)).toMatchObject({ type: "failed", transient: true });
    expect(tavilyNotice({ results: [] }, 5)).toBeNull();
    expect(tavilyNotice("text", 5)).toBeNull();
  });

  // synthetic: a one-result reply with an ISO date, to pin the arguments that a quoted query, a start date and a site produce;
  // the reply a plain search really gets (with RFC 1123 dates) is recorded in fixtures/tavily-keyless/search.
  test("results become hits; the call carries the keyless header and the search arguments", async () => {
    const { keyless, stub } = backend({ results: [{ title: "T", url: "https://e.com/1", content: "c", published_date: "2026-05-05" }] });
    const out = await keyless.search({ ...REQUEST, query: 'say "x y"', after: "2026-01-01", site: "e.com", maxResults: 3 }, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "tavily-keyless", date: "2026-05-05", snippet: "c" }] });
    const call = stub.calls[0]!;
    expect(call.headers["x-tavily-access-mode"]).toBe("keyless");
    expect((call.body as any).params).toEqual({
      name: "tavily_search",
      arguments: { query: 'say "x y"', max_results: 3, include_published_date: true, start_date: "2026-01-01", include_domains: ["e.com"], exact_match: true },
    });
  });

  // guessed (not recorded): an empty `results` array as the REST API returns it. synthetic: a payload with neither results nor a code.
  test("empty and malformed results", async () => {
    expect(await backend({ results: [] }).keyless.search(REQUEST, signal)).toEqual({ type: "empty" });
    expect(await backend({ weird: true }).keyless.search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
  });

  test("metadata", () => {
    expect(createTavilyKeyless()).toMatchObject({ id: "tavily-keyless", family: "tavily", general: true, budget: { type: "unknown" } });
  });
});
