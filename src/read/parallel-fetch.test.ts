import { describe, expect, test } from "bun:test";
import { McpClient } from "../backends/mcp.ts";
import { json, stubFetch, type RecordedRequest } from "../backends/stub.ts";
import { createParallelFetchReader, parseParallelFetch } from "./parallel-fetch.ts";

const signal = new AbortController().signal;

describe("parallel-fetch reader", () => {
  test("prefers full_content, falls back to excerpts", () => {
    expect(parseParallelFetch({ results: [{ title: " T ", full_content: "full", excerpts: ["e"] }], errors: [] }, "https://e.com")).toEqual({
      type: "page",
      page: { url: "https://e.com", title: "T", text: "full", backend: "parallel-fetch" },
    });
    expect(parseParallelFetch({ results: [{ title: "", excerpts: ["a", "b"] }] }, "https://e.com")).toMatchObject({
      type: "page",
      page: { title: null, text: "a\n\nb", excerpt: true },
    });
  });

  test("no result is about the page (rejected) and echoes the error entry; a bad shape is a transient failure", () => {
    expect(parseParallelFetch({ results: [], errors: [{ url: "https://e.com", error_type: "fetch_failed" }] }, "https://e.com")).toMatchObject({
      type: "rejected",
      detail: expect.stringContaining("fetch_failed"),
    });
    expect(parseParallelFetch({ results: [{ title: "x" }] }, "https://e.com")).toMatchObject({ type: "rejected" });
    expect(parseParallelFetch({}, "https://e.com")).toMatchObject({ type: "failed", transient: true });
  });

  test("runs the session handshake, then web_fetch with the URL", async () => {
    const stub = stubFetch((request: RecordedRequest) => {
      const body = request.body as { id?: number; method: string };
      if (body.method === "initialize") return json({ id: body.id, result: {} }, { headers: { "mcp-session-id": "s" } });
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return json({ id: body.id, result: { structuredContent: { results: [{ title: "T", full_content: "x" }], errors: [] }, content: [] } });
    });
    const reader = createParallelFetchReader(() => undefined, new McpClient({ url: "https://x.test", session: true, fetchImpl: stub.fetchImpl }));
    expect(await reader.read("https://e.com/p", signal)).toMatchObject({ type: "page", page: { text: "x" } });
    expect(stub.calls.map((c) => (c.body as { method: string }).method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    const args = (stub.calls[2]!.body as any).params;
    expect(args.name).toBe("web_fetch");
    expect(args.arguments).toMatchObject({ urls: ["https://e.com/p"], full_content: true });
  });

  describe("with a key", () => {
    const KEY = "test-key-not-real";
    // Response shape from https://docs.parallel.ai/extract/extract-quickstart (2026-11-17).
    const SAMPLE = {
      extract_id: "extract_1",
      results: [{ url: "https://e.com/p", title: "T", publish_date: null, excerpts: ["short"], full_content: "the whole page" }],
      errors: [],
      warnings: null,
      usage: [{ name: "sku_extract_excerpts", count: 1 }],
      session_id: "session_1",
    };
    const idle = () => new McpClient({ url: "https://x.test", session: true, fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch });

    test("posts to /v1/extract with x-api-key and asks for the full content", async () => {
      const stub = stubFetch(() => json(SAMPLE));
      const out = await createParallelFetchReader(() => KEY, idle(), stub.fetchImpl).read("https://e.com/p", signal);
      expect(out).toMatchObject({ type: "page", page: { title: "T", text: "the whole page", backend: "parallel-fetch" } });
      const call = stub.calls[0]!;
      expect(call).toMatchObject({ url: "https://api.parallel.ai/v1/extract", method: "POST" });
      expect(call.headers["x-api-key"]).toBe(KEY);
      expect(call.body).toEqual({ urls: ["https://e.com/p"], advanced_settings: { full_content: true } });
    });

    test("a URL that failed inside an HTTP 200 reply is rejected", async () => {
      const body = { results: [], errors: [{ url: "https://e.com/p", error_type: "fetch_failed", http_status_code: 404, content: "gone" }] };
      const out = await createParallelFetchReader(() => KEY, idle(), stubFetch(() => json(body)).fetchImpl).read("https://e.com/p", signal);
      expect(out).toMatchObject({ type: "rejected", detail: expect.stringContaining("fetch_failed") });
    });

    test("the budget follows the key; 402 is quota", async () => {
      let key: string | undefined;
      const reader = createParallelFetchReader(() => key, idle());
      expect(reader.budget).toEqual({ type: "unknown" });
      key = KEY;
      expect(reader.budget).toEqual({ type: "monthly", limit: 5000 });
      expect(await createParallelFetchReader(() => KEY, idle(), stubFetch(() => json({}, { status: 402 })).fetchImpl).read("https://e.com/p", signal)).toMatchObject({ type: "quota" });
    });
  });
});
