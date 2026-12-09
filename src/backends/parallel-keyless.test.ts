import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { loadFixture, replay, type Fixture } from "./fixtures/fixture.ts";
import { McpClient } from "./mcp.ts";
import { createParallel, MCP_URL } from "./parallel.ts";

const signal = new AbortController().signal;
const search = loadFixture(import.meta.dir, "parallel-keyless", "search");

function keyless(fixture: Fixture) {
  const { fetchImpl, calls } = replay(fixture);
  const backend = createParallel(() => undefined, new McpClient({ url: MCP_URL, session: true, fetchImpl }), fetchImpl);
  return { backend, calls };
}

const recordedResults = (search.exchanges[2]!.response.body as { json: { result: { structuredContent: { results: { publish_date: string | null }[] } } } }).json.result
  .structuredContent.results;

describe("parallel without a key against a recorded answer", () => {
  test("the handshake comes first, then web_search; the first five of ten structured results become hits", async () => {
    const { backend, calls } = keyless(search);
    const out = await backend.search({ ...REQUEST, query: search.input, maxResults: 5 }, signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    const { hits } = out;

    expect(recordedResults).toHaveLength(10);
    expect(hits.map((h) => [h.title, h.url])).toEqual([
      ["Write-Ahead Logging - sqlite.org", "https://sqlite.org/wal.html?trk=public_post_comment-text"],
      ["WAL-mode File Format - SQLite", "https://sqlite.org/walformat.html"],
      ["Temporary Files Used By SQLite", "https://sqlite.org/tempfiles.html"],
      ["Isolation In SQLite", "https://www.sqlite.org/isolation.html"],
      ["Database File Format", "https://www.sqlite.org/fileformat.html"],
    ]);
    expect(hits.every((h) => h.backend === "parallel")).toBe(true);
    expect(hits.map((h) => h.date)).toEqual([null, null, null, null, null]);
    expect(hits[0]!.snippet.startsWith("SQLite Small. Fast. Reliable. Choose any three. * About * Documentation * Download")).toBe(true);
    expect(hits.every((h) => h.snippet.length === 500 && h.snippet.endsWith("…"))).toBe(true);

    expect(calls.map((c) => (c.body as { method: string }).method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(calls.every((c) => c.method === "POST" && c.url === "https://search.parallel.ai/mcp")).toBe(true);
    expect(calls.every((c) => c.headers["x-api-key"] === undefined && c.headers.authorization === undefined)).toBe(true);

    const session = search.exchanges[0]!.response.headers["mcp-session-id"];
    expect(session).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[0]!.headers["mcp-session-id"]).toBeUndefined();
    expect(calls[1]!.headers["mcp-session-id"]).toBe(session!);
    expect(calls[2]!.headers["mcp-session-id"]).toBe(session!);
    expect(calls[2]!.headers["mcp-protocol-version"]).toBe("2025-06-18");

    const call = calls[2]!.body as { id: number; params: { name: string; arguments: Record<string, unknown> } };
    expect(call.id).toBe(2);
    expect(call.params.name).toBe("web_search");
    expect(call.params.arguments).toEqual({
      objective: "sqlite wal mode",
      search_queries: ["sqlite wal mode"],
      session_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  test("with room for ten hits, the two results that carry a publish_date keep it as their date", async () => {
    const { backend } = keyless(search);
    const out = await backend.search({ ...REQUEST, query: search.input, maxResults: 10 }, signal);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);

    expect(recordedResults.map((r) => r.publish_date)).toEqual([null, null, null, null, null, "2026-10-18", "2026-10-07", null, null, null]);
    expect(out.hits.map((h) => h.date)).toEqual([null, null, null, null, null, "2026-10-18", "2026-10-07", null, null, null]);
    expect(out.hits[5]!.url).toBe("https://sqlpress.com/blog/sqlite-wal-mode");
    expect(out.hits[6]!.url).toBe("https://sqldocs.org/sqlite-write-ahead-logging");
  });
});
