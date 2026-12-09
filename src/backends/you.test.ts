import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { loadFixture, replay } from "./fixtures/fixture.ts";
import { McpClient } from "./mcp.ts";
import { createYou, MCP_URL } from "./you.ts";

const signal = new AbortController().signal;
const rateLimited = loadFixture(import.meta.dir, "you", "rate-limited");

describe("you against a recorded answer", () => {
  test("a rate-limited search comes back as HTTP 200 with the error in the second stream event, and is throttled with that message and no retry time", async () => {
    expect(rateLimited.exchanges[0]!.response.status).toBe(200);
    const { fetchImpl, calls } = replay(rateLimited);
    const you = createYou(new McpClient({ url: MCP_URL, session: false, fetchImpl }));
    const out = await you.search({ ...REQUEST, query: rateLimited.input, maxResults: 5 }, signal);

    expect(out).toEqual({ type: "throttled", retryAfterMs: null, detail: "Error: Rate limited by You.com API. Please try again later." });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://api.you.com/mcp?profile=free", method: "POST" });
    expect(calls[0]!.headers.accept).toBe("application/json, text/event-stream");
    expect(calls[0]!.headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect(calls[0]!.headers["mcp-session-id"]).toBeUndefined();
    expect(calls[0]!.body).toEqual(rateLimited.exchanges[0]!.request.body);
    expect(calls[0]!.body).toMatchObject({
      method: "tools/call",
      params: { name: "you-search", arguments: { query: "sqlite wal mode", count: 5, extraction: "highlights" } },
    });
  });
});
