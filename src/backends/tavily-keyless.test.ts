import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { McpClient } from "./mcp.ts";
import { json, stubFetch, type RecordedRequest } from "./stub.ts";
import { createTavilyKeyless, tavilyNotice } from "./tavily-keyless.ts";

const signal = new AbortController().signal;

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
  test("the per-IP cap notice is quota with resumeAt from retry_after_seconds", async () => {
    const { keyless } = backend({
      code: "monthly_cap_reached_bonus_eligible",
      message: "Monthly cap reached. Sign up for a key.",
      next_actions: ["answer a survey", "create an account"],
      retry_after_seconds: 3600,
    });
    expect(await keyless.search(REQUEST, signal)).toEqual({
      type: "quota",
      resumeAt: 1_000_000 + 3_600_000,
      detail: "monthly_cap_reached_bonus_eligible: Monthly cap reached. Sign up for a key.",
    });
  });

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

  test("empty and malformed results", async () => {
    expect(await backend({ results: [] }).keyless.search(REQUEST, signal)).toEqual({ type: "empty" });
    expect(await backend({ weird: true }).keyless.search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
  });

  test("metadata", () => {
    expect(createTavilyKeyless()).toMatchObject({ id: "tavily-keyless", family: "tavily", general: true, budget: { type: "unknown" } });
  });
});
