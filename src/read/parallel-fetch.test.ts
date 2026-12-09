import { describe, expect, test } from "bun:test";
import { loadFixture, replay } from "../backends/fixtures/fixture.ts";
import { McpClient } from "../backends/mcp.ts";
import { json, stubFetch } from "../backends/stub.ts";
import type { ReadOutcome } from "../outcome.ts";
import { createParallelFetchReader, MCP_URL, parseParallelFetch } from "./parallel-fetch.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";
const keyedPage = loadFixture(import.meta.dir, "parallel-fetch", "page");
const keylessPage = loadFixture(import.meta.dir, "parallel-fetch-keyless", "page");

/** An MCP client whose network must stay unused when a key is set. */
function untouchedMcp(): { client: McpClient; calls: number[] } {
  const calls: number[] = [];
  const fetchImpl = (async () => {
    calls.push(1);
    return new Response("{}");
  }) as unknown as typeof fetch;
  return { client: new McpClient({ url: "https://x.test", session: true, fetchImpl }), calls };
}

/** Both recorded reads are of https://example.com/; the service sends the page as one seven-paragraph text, once as `excerpts` and once as `full_content`. */
function expectExampleDomain(out: ReadOutcome): void {
  if (out.type !== "page") throw new Error(`expected a page, got ${out.type}`);
  expect(out.page).toEqual({ url: "https://example.com/", title: "Example Domain", text: expect.any(String), backend: "parallel-fetch" });
  const paragraphs = out.page.text.split("\n\n");
  expect(paragraphs).toHaveLength(7);
  expect(paragraphs[0]).toBe("This domain is for use in documentation examples without needing permission. This is not a service; avoid relying on it for testing and monitoring purposes.");
  expect(paragraphs[2]!.startsWith("该域名仅用于文档示例")).toBe(true);
  expect(paragraphs[6]).toBe("[Learn more](https://iana.org/help/example-domains)");
  expect(out.page.text.length).toBe(958);
}

describe("parallel-fetch reader against recorded answers", () => {
  test("without a key: the session handshake, then web_fetch with the URL; the page is the full content, not an excerpt", async () => {
    const { fetchImpl, calls } = replay(keylessPage);
    const reader = createParallelFetchReader(() => undefined, new McpClient({ url: MCP_URL, session: true, fetchImpl }), fetchImpl);
    expectExampleDomain(await reader.read(keylessPage.input, signal));

    expect(calls.map((c) => (c.body as { method: string }).method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(calls.every((c) => c.method === "POST" && c.url === "https://search.parallel.ai/mcp")).toBe(true);
    const session = keylessPage.exchanges[0]!.response.headers["mcp-session-id"];
    expect(calls[0]!.headers["mcp-session-id"]).toBeUndefined();
    expect(calls[1]!.headers["mcp-session-id"]).toBe(session!);
    expect(calls[2]!.headers["mcp-session-id"]).toBe(session!);
    expect(calls.every((c) => c.headers["x-api-key"] === undefined)).toBe(true);

    const call = calls[2]!.body as { id: number; params: { name: string; arguments: Record<string, unknown> } };
    expect(call.id).toBe(2);
    expect(call.params.name).toBe("web_fetch");
    expect(call.params.arguments).toEqual({ urls: ["https://example.com/"], full_content: true, session_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  });

  test("with a key: a POST to /v1/extract with x-api-key asking for the full content; the MCP endpoint stays unused", async () => {
    const { fetchImpl, calls } = replay(keyedPage);
    const mcp = untouchedMcp();
    expectExampleDomain(await createParallelFetchReader(() => KEY, mcp.client, fetchImpl).read(keyedPage.input, signal));

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://api.parallel.ai/v1/extract", method: "POST" });
    expect(calls[0]!.headers["x-api-key"]).toBe(KEY);
    expect(calls[0]!.body).toEqual({ urls: ["https://example.com/"], advanced_settings: { full_content: true } });
    expect(mcp.calls).toHaveLength(0);
  });
});

describe("parallel-fetch reader", () => {
  // synthetic: a result with both fields, and one with only excerpts and an empty title.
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
    // guessed (not recorded): the shape of an `errors[]` entry, which the service documents only loosely (https://docs.parallel.ai/extract/extract-quickstart).
    expect(parseParallelFetch({ results: [], errors: [{ url: "https://e.com", error_type: "fetch_failed" }] }, "https://e.com")).toMatchObject({
      type: "rejected",
      detail: expect.stringContaining("fetch_failed"),
    });
    // synthetic: a result without any text, and a body without `results`.
    expect(parseParallelFetch({ results: [{ title: "x" }] }, "https://e.com")).toMatchObject({ type: "rejected" });
    expect(parseParallelFetch({}, "https://e.com")).toMatchObject({ type: "failed", transient: true });
  });

  describe("with a key", () => {
    const idle = () => untouchedMcp().client;

    // guessed (not recorded): an `errors[]` entry in an HTTP 200 reply, in the shape of https://docs.parallel.ai/extract/extract-quickstart; a failing URL was not recorded.
    test("a URL that failed inside an HTTP 200 reply is rejected", async () => {
      const body = { results: [], errors: [{ url: "https://e.com/p", error_type: "fetch_failed", http_status_code: 404, content: "gone" }] };
      const out = await createParallelFetchReader(() => KEY, idle(), stubFetch(() => json(body)).fetchImpl).read("https://e.com/p", signal);
      expect(out).toMatchObject({ type: "rejected", detail: expect.stringContaining("fetch_failed") });
    });

    // guessed (not recorded): HTTP 402 when the free credit is used up (https://docs.parallel.ai/extract/extract-quickstart); it cannot be provoked harmlessly.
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
