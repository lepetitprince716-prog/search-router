import { describe, expect, test } from "bun:test";
import { createParallel, parallelObjective, parallelQueries, parseParallelResults } from "./parallel.ts";
import { McpClient } from "./mcp.ts";
import { createYou, parseYouResults, youFreshness, youQuery } from "./you.ts";
import { REQUEST } from "../route/fakes.ts";

function client(session: boolean, payload: unknown, capture: any[] = []): McpClient {
  const fetchImpl = (async (_u: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    capture.push(body);
    if (body.method === "initialize") {
      return new Response(JSON.stringify({ id: body.id, result: {} }), { headers: { "mcp-session-id": "s" } });
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    return new Response(JSON.stringify({ id: body.id, result: { structuredContent: payload, content: [] } }));
  }) as unknown as typeof fetch;
  return new McpClient({ url: "https://x.test", session, fetchImpl });
}

const signal = new AbortController().signal;

describe("you", () => {
  test("query and freshness", () => {
    expect(youQuery({ ...REQUEST, query: "a b", site: "example.com" })).toBe("a b site:example.com");
    expect(youQuery({ ...REQUEST, query: "x".repeat(500) }).length).toBe(400);
    expect(youFreshness(null, "2026-11-17")).toBeNull();
    expect(youFreshness("2026-11-01", "2026-11-17")).toBe("2026-11-01to2026-11-17");
    expect(youFreshness("2027-01-01", "2026-11-17")).toBe("2026-11-17to2026-11-17");
  });

  test("parses results, preferring description over snippets", () => {
    const raw = parseYouResults(
      { results: { web: [{ url: "https://e.com", title: "t", description: "", snippets: ["s1"], page_age: "2026-01-01" }] } },
      5,
    );
    expect(raw).toEqual([{ title: "t", url: "https://e.com", snippet: "s1", date: "2026-01-01" }]);
    expect(parseYouResults({ results: {} }, 5)).toEqual([]);
    expect(parseYouResults({ nope: 1 }, 5)).toBeNull();
  });

  test("the snippet is the description followed by the highlights, without repeating the description", () => {
    const raw = parseYouResults(
      {
        results: {
          web: [
            {
              url: "https://e.com",
              title: "t",
              description: "About WAL.",
              contents: { highlights: ["About WAL. And more", "Readers do not block writers.", "", 7] },
            },
            { url: "https://e.com/2", title: "u", contents: { highlights: ["only passage"] } },
          ],
        },
      },
      5,
    );
    expect(raw?.map((r) => r.snippet)).toEqual(["About WAL. Readers do not block writers.", "only passage"]);
  });

  test("a long highlight list is cut to 500 characters in the hit", async () => {
    const web = [{ url: "https://e.com/1", title: "One", description: "d", contents: { highlights: Array.from({ length: 40 }, (_, i) => `passage ${i} ${"x".repeat(60)}`) } }];
    const out = await createYou(client(false, { results: { web } })).search(REQUEST, signal);
    const length = out.type === "hits" ? out.hits[0]!.snippet.length : 0;
    expect(length).toBeGreaterThan(450);
    expect(length).toBeLessThanOrEqual(500);
    expect(out.type === "hits" && out.hits[0]!.snippet.startsWith("d passage 0 ")).toBe(true);
  });

  test("hits, empty and failed shape", async () => {
    const calls: any[] = [];
    const web = [{ url: "https://e.com/1", title: "One", description: "d", page_age: "2026-02-02T00:00:00" }, { url: "bad", title: "x" }];
    const you = createYou(client(false, { results: { web } }, calls), () => new Date("2026-11-17T00:00:00Z"));
    const out = await you.search({ ...REQUEST, after: "2026-11-01", maxResults: 4 }, signal);
    expect(out).toEqual({
      type: "hits",
      hits: [{ title: "One", url: "https://e.com/1", snippet: "d", date: "2026-02-02", backend: "you" }],
    });
    expect(calls[0].params.arguments).toEqual({ query: "q", count: 4, extraction: "highlights", freshness: "2026-11-01to2026-11-17" });

    expect(await createYou(client(false, { results: { web: [] } })).search(REQUEST, signal)).toEqual({ type: "empty" });
    expect(await createYou(client(false, { weird: true })).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
  });

  test("metadata", () => {
    const you = createYou();
    expect(you).toMatchObject({ id: "you", family: "you", general: true, budget: { type: "daily", limit: 100 } });
    expect(you.costOf(REQUEST)).toBe(1);
  });
});

describe("parallel", () => {
  test("queries drop quotes; objective carries date and site hints", () => {
    expect(parallelQueries({ ...REQUEST, query: 'say "tail at scale" now', site: "acm.org" })).toEqual(["say tail at scale now site:acm.org"]);
    expect(parallelObjective({ ...REQUEST, after: "2026-01-01", site: "acm.org" })).toBe(
      "q Only results published on or after 2026-01-01. Prefer results from acm.org.",
    );
  });

  test("parses excerpts into one snippet", () => {
    expect(parseParallelResults({ results: [{ url: "https://e.com", title: "t", publish_date: "2013-02-01", excerpts: ["a", "b"] }] }, 5)).toEqual([
      { title: "t", url: "https://e.com", snippet: "a b", date: "2013-02-01" },
    ]);
    expect(parseParallelResults({}, 5)).toBeNull();
  });

  test("runs the session handshake and returns hits", async () => {
    const calls: any[] = [];
    const par = createParallel(() => undefined, client(true, { results: [{ url: "https://e.com/1", title: "T", publish_date: null, excerpts: ["x"] }] }, calls));
    const out = await par.search(REQUEST, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "parallel", date: null }] });
    expect(calls.map((c) => c.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(calls[2].params.arguments.session_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("empty results", async () => {
    expect(await createParallel(() => undefined, client(true, { results: [] })).search(REQUEST, signal)).toEqual({ type: "empty" });
  });
});
