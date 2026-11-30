import { describe, expect, test } from "bun:test";
import type { SearchRequest, SearchResponse } from "../outcome.ts";
import { handleMessage, INVALID_PARAMS, INVALID_REQUEST, METHOD_NOT_FOUND, SERVER_NAME } from "./handle.ts";
import { MAX_MAX_CHARS, MIN_MAX_CHARS } from "../read/request.ts";
import { TOOLS, type ToolDeps } from "./tools.ts";

const RESPONSE: SearchResponse = {
  verdict: "answered",
  hits: [{ title: "t", url: "https://a.example.com/", snippet: "s", date: null, backend: "you" }],
  classification: { kind: "other", exact: false, recencyDays: null, chinese: false },
  coverage: { asked: [{ backend: "you", outcome: "hits", latencyMs: 5, hitCount: 1, hedged: false }], skipped: [] },
  warnings: ["snippet_only"],
  elapsedMs: 5,
};

interface Spy extends ToolDeps {
  searched: SearchRequest[];
  read_: { url: string; maxChars: number | undefined }[];
}

function deps(over: Partial<ToolDeps> = {}): Spy {
  const spy: Spy = {
    searched: [],
    read_: [],
    async search(request) {
      spy.searched.push(request);
      return RESPONSE;
    },
    async read(url, maxChars) {
      spy.read_.push({ url, maxChars });
      return { verdict: "read", page: { url, title: "T", text: "body", backend: "jina", excerpt: false, truncated: false }, asked: [], warnings: [], elapsedMs: 1 };
    },
    ...over,
  };
  return spy;
}

const call = (name: string, args?: unknown) => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });

function textOf(response: Awaited<ReturnType<typeof handleMessage>>): { isError?: boolean; text: string } {
  const r = (response as { result: { content: { text: string }[]; isError?: boolean } }).result;
  return { isError: r.isError, text: r.content[0]!.text };
}

describe("lifecycle", () => {
  test("initialize echoes a supported protocol version and declares tools", async () => {
    const r = await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, deps());
    expect(r).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: "0.1.0" } },
    });
  });

  test("initialize answers with its newest version when the client asks for an unknown one", async () => {
    const r = await handleMessage({ jsonrpc: "2.0", id: "a", method: "initialize", params: { protocolVersion: "1999-01-01" } }, deps());
    expect((r as { result: { protocolVersion: string } }).result.protocolVersion).toBe("2025-06-18");
  });

  test("initialize without params.protocolVersion is invalid params", async () => {
    const r = await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize" }, deps());
    expect(r).toMatchObject({ id: 1, error: { code: INVALID_PARAMS } });
  });

  test("notifications and stray responses get no reply, even for an unknown method", async () => {
    expect(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, deps())).toBeNull();
    expect(await handleMessage({ jsonrpc: "2.0", method: "notifications/whatever" }, deps())).toBeNull();
    expect(await handleMessage({ jsonrpc: "2.0", id: 3, result: {} }, deps())).toBeNull();
  });

  test("ping answers an empty result; an unknown method is -32601", async () => {
    expect(await handleMessage({ jsonrpc: "2.0", id: 2, method: "ping" }, deps())).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    expect(await handleMessage({ jsonrpc: "2.0", id: 3, method: "resources/list" }, deps())).toMatchObject({ id: 3, error: { code: METHOD_NOT_FOUND } });
  });

  test.each([
    ["not an object", 5],
    ["an array", []],
    ["wrong version", { jsonrpc: "1.0", id: 1, method: "ping" }],
    ["id of a bad type", { jsonrpc: "2.0", id: {}, method: "ping" }],
  ])("invalid request: %s", async (_name, value) => {
    expect(await handleMessage(value, deps())).toMatchObject({ id: null, error: { code: INVALID_REQUEST } });
  });

  test("invalid request keeps the id when it is readable", async () => {
    expect(await handleMessage({ jsonrpc: "2.0", id: 1, method: 4 }, deps())).toMatchObject({ id: 1, error: { code: INVALID_REQUEST } });
  });
});

describe("tools/list", () => {
  test("lists search and read with object input schemas", async () => {
    const r = (await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps())) as {
      result: { tools: { name: string; inputSchema: { type: string; required: string[] } }[] };
    };
    expect(r.result.tools.map((t) => t.name)).toEqual(["search", "read"]);
    for (const tool of r.result.tools) expect(tool.inputSchema.type).toBe("object");
    expect(r.result.tools.map((t) => t.inputSchema.required)).toEqual([["query"], ["url"]]);
  });
});

describe("tools/call search", () => {
  test("maps the snake_case arguments onto a SearchRequest and returns compact JSON", async () => {
    const d = deps();
    const r = await handleMessage(
      call("search", { query: " hedged requests ", need: "verify", after: "2026-01-02", site: "Example.com", new_name: "Foo", max_results: 3 }),
      d,
    );
    expect(d.searched).toEqual([{ query: "hedged requests", need: "verify", after: "2026-01-02", site: "example.com", newName: "Foo", maxResults: 3 }]);
    const { isError, text } = textOf(r);
    expect(isError).toBeUndefined();
    expect(text).not.toContain("\n");
    expect(JSON.parse(text)).toEqual({ verdict: "answered", hits: [{ title: "t", url: "https://a.example.com/", snippet: "s" }], asked: { you: "hits" } });
  });

  test("verbose returns the full response; a verbose that is not a boolean is a tool error", async () => {
    const { text } = textOf(await handleMessage(call("search", { query: "x", verbose: true }), deps()));
    expect(JSON.parse(text)).toEqual(RESPONSE);
    const d = deps();
    const bad = textOf(await handleMessage(call("search", { query: "x", verbose: "yes" }), d));
    expect(bad.isError).toBe(true);
    expect(d.searched).toEqual([]);
  });

  test("defaults apply and nothing else is required", async () => {
    const d = deps();
    await handleMessage(call("search", { query: "x" }), d);
    expect(d.searched[0]).toEqual({ query: "x", need: "quick", after: null, site: null, newName: null, maxResults: 8 });
  });

  test.each([
    [{}, "query"],
    [{ query: "x", need: "fast" }, "need"],
    [{ query: "x", after: "soon" }, "after"],
    [{ query: "x", max_results: 99 }, "maxResults"],
    [{ query: "x", site: "https://example.com/a" }, "site"],
  ])("bad arguments %j are a tool error, search never runs", async (args, field) => {
    const d = deps();
    const { isError, text } = textOf(await handleMessage(call("search", args), d));
    expect(isError).toBe(true);
    expect(text).toContain(field);
    expect(d.searched).toEqual([]);
  });

  test("missing arguments object behaves like an empty one", async () => {
    const { isError } = textOf(await handleMessage(call("search"), deps()));
    expect(isError).toBe(true);
  });

  test("a throwing search becomes a tool error, not a protocol error", async () => {
    const d = deps({
      async search() {
        throw new Error("boom");
      },
    });
    const { isError, text } = textOf(await handleMessage(call("search", { query: "x" }), d));
    expect(isError).toBe(true);
    expect(text).toContain("boom");
  });
});

describe("tool definitions", () => {
  test("both together stay under 1,600 characters of JSON: they are sent in every session that registers the server", () => {
    expect(JSON.stringify(TOOLS).length).toBeLessThan(1600);
  });
});

describe("tools/call read", () => {
  test("passes url and max_chars through", async () => {
    const d = deps();
    const { isError, text } = textOf(await handleMessage(call("read", { url: " https://example.com/a ", max_chars: 500 }), d));
    expect(isError).toBeUndefined();
    expect(d.read_).toEqual([{ url: "https://example.com/a", maxChars: 500 }]);
    expect(JSON.parse(text)).toEqual({ verdict: "read", url: "https://example.com/a", title: "T", text: "body" });
  });

  test("max_chars is optional", async () => {
    const d = deps();
    await handleMessage(call("read", { url: "https://example.com/" }), d);
    expect(d.read_).toEqual([{ url: "https://example.com/", maxChars: undefined }]);
  });

  test.each([
    [{}],
    [{ url: "" }],
    [{ url: "not a url" }],
    [{ url: "file:///etc/hosts" }],
    [{ url: "https://example.com/", max_chars: 0 }],
    [{ url: "https://example.com/", max_chars: MIN_MAX_CHARS - 1 }],
    [{ url: "https://example.com/", max_chars: MAX_MAX_CHARS + 1 }],
    [{ url: "https://example.com/", max_chars: "1000" }],
  ])("bad arguments %j are a tool error, nothing is read", async (args) => {
    const d = deps();
    expect(textOf(await handleMessage(call("read", args), d)).isError).toBe(true);
    expect(d.read_).toEqual([]);
  });

  test("the limits at the edge are accepted and passed on unchanged", async () => {
    const d = deps();
    await handleMessage(call("read", { url: "https://example.com/", max_chars: MIN_MAX_CHARS }), d);
    await handleMessage(call("read", { url: "https://example.com/", max_chars: MAX_MAX_CHARS }), d);
    expect(d.read_.map((r) => r.maxChars)).toEqual([MIN_MAX_CHARS, MAX_MAX_CHARS]);
  });
});

describe("tools/call envelope", () => {
  test("an unknown tool and malformed params are invalid params", async () => {
    expect(await handleMessage(call("nope", {}), deps())).toMatchObject({ error: { code: INVALID_PARAMS } });
    expect(await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }, deps())).toMatchObject({ error: { code: INVALID_PARAMS } });
    expect(await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call" }, deps())).toMatchObject({ error: { code: INVALID_PARAMS } });
    expect(await handleMessage(call("search", "x"), deps())).toMatchObject({ error: { code: INVALID_PARAMS } });
  });
});
