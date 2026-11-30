import { describe, expect, test } from "bun:test";
import { classifyErrorText, classifyHttp, McpClient, parseRpcBody, retryAfterMs } from "./mcp.ts";

interface Seen {
  method: string;
  headers: Record<string, string>;
  body: any;
}

function rpcReply(id: unknown, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function toolResult(payload: unknown, via: "structured" | "text" = "structured") {
  return via === "structured"
    ? { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload }
    : { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

/** A scripted server: `handle` sees every request and returns a Response. */
function scripted(handle: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>));
    const body = JSON.parse(init.body as string);
    const entry: Seen = { method: body.method, headers, body };
    seen.push(entry);
    if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return handle(entry);
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
}

describe("parseRpcBody", () => {
  test("plain JSON", () => {
    expect(parseRpcBody('{"jsonrpc":"2.0","id":1,"result":{"a":1}}')).toEqual([{ jsonrpc: "2.0", id: 1, result: { a: 1 } } as any]);
  });
  test("SSE with event and data lines, several events", () => {
    const sse = 'event: message\ndata: {"id":1,"result":{"a":1}}\n\nevent: message\ndata: {"id":2,\ndata: "result":{"b":2}}\n\n';
    expect(parseRpcBody(sse)).toEqual([{ id: 1, result: { a: 1 } }, { id: 2, result: { b: 2 } }]);
  });
  test("CRLF SSE and garbage events", () => {
    expect(parseRpcBody('data: nope\r\n\r\ndata: {"id":3,"result":{}}\r\n\r\n')).toEqual([{ id: 3, result: {} }]);
  });
  test("empty and malformed bodies", () => {
    expect(parseRpcBody("")).toEqual([]);
    expect(parseRpcBody("{not json")).toEqual([]);
  });
});

describe("classifyErrorText", () => {
  test("quota words", () => {
    expect(classifyErrorText('{"code":"monthly_cap_reached","retry_after_seconds":3600}')).toMatchObject({ type: "quota" });
    expect(classifyErrorText("Daily quota exceeded")).toMatchObject({ type: "quota" });
  });
  test("throttling and its retry hint", () => {
    expect(classifyErrorText("Too many requests, retry after 30")).toEqual({
      type: "throttled",
      retryAfterMs: 30_000,
      detail: "Too many requests, retry after 30",
    });
    expect(classifyErrorText("rate limit")).toMatchObject({ type: "throttled", retryAfterMs: null });
  });
  test("a request for the caller to act is failed, not followed", () => {
    const f = classifyErrorText("Please complete our survey and upgrade your plan to continue");
    expect(f).toMatchObject({ type: "failed", transient: false });
    expect((f as any).detail).toContain("ignored");
  });
  test("nothing recognisable", () => {
    expect(classifyErrorText("internal glitch")).toBeNull();
  });
});

describe("classifyHttp", () => {
  const reply = (status: number, text = "", headers: Record<string, string> = {}) => ({ status, text, headers: new Headers(headers) });
  test("429 is throttled, with Retry-After", () => {
    expect(classifyHttp(reply(429, "slow", { "retry-after": "12" }))).toMatchObject({ type: "throttled", retryAfterMs: 12_000 });
  });
  test("429 that talks about the quota is quota", () => {
    expect(classifyHttp(reply(429, "Daily limit reached"))).toMatchObject({ type: "quota" });
  });
  test("402 is quota", () => {
    expect(classifyHttp(reply(402))).toMatchObject({ type: "quota" });
  });
  test("5xx and 408 are transient, other 4xx are not", () => {
    expect(classifyHttp(reply(503))).toMatchObject({ type: "failed", transient: true });
    expect(classifyHttp(reply(408))).toMatchObject({ type: "failed", transient: true });
    expect(classifyHttp(reply(401))).toMatchObject({ type: "failed", transient: false });
  });
  test("Retry-After as a date", () => {
    const h = new Headers({ "retry-after": new Date(1_000_000 + 5000).toUTCString() });
    expect(retryAfterMs(h, 1_000_000 - 1000)).toBeGreaterThan(4000);
    expect(retryAfterMs(new Headers())).toBeNull();
  });
});

describe("McpClient stateless", () => {
  test("calls tools/call directly, no initialize, protocol header set", async () => {
    const { seen, fetchImpl } = scripted((s) => new Response(rpcReply(s.body.id, toolResult({ ok: 1 }))));
    const c = new McpClient({ url: "https://x.test/mcp", session: false, headers: { "x-extra": "1" }, fetchImpl });
    expect(await c.callTool("t", { a: 1 })).toEqual({ type: "ok", value: { ok: 1 } });
    expect(seen.map((s) => s.method)).toEqual(["tools/call"]);
    expect(seen[0]!.headers["mcp-protocol-version"]).toBe("2025-06-18");
    expect(seen[0]!.headers["user-agent"]).toBe("search-router/0.1.0");
    expect(seen[0]!.headers["x-extra"]).toBe("1");
    expect(seen[0]!.body.params).toEqual({ name: "t", arguments: { a: 1 } });
  });

  test("reads an SSE body and falls back to the text content when there is no structuredContent", async () => {
    const { fetchImpl } = scripted(
      (s) =>
        new Response(`event: message\ndata: ${rpcReply(s.body.id, toolResult({ v: 2 }, "text"))}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const c = new McpClient({ url: "https://x.test/mcp", session: false, fetchImpl });
    expect(await c.callTool("t", {})).toEqual({ type: "ok", value: { v: 2 } });
  });

  test("isError with quota text is quota; with unknown text is a transient failure", async () => {
    const reply = (text: string) =>
      scripted((s) => new Response(rpcReply(s.body.id, { isError: true, content: [{ type: "text", text }] })));
    const quota = new McpClient({ url: "https://x.test", session: false, fetchImpl: reply("monthly cap reached").fetchImpl });
    expect(await quota.callTool("t", {})).toMatchObject({ type: "quota" });
    const other = new McpClient({ url: "https://x.test", session: false, fetchImpl: reply("boom").fetchImpl });
    expect(await other.callTool("t", {})).toMatchObject({ type: "failed", transient: true });
  });

  test("rpc error, HTTP error, malformed body", async () => {
    const rpcError = scripted((s) => new Response(JSON.stringify({ id: s.body.id, error: { code: -32000, message: "rate limit hit" } })));
    expect(await new McpClient({ url: "https://x.test", session: false, fetchImpl: rpcError.fetchImpl }).callTool("t", {})).toMatchObject({
      type: "throttled",
    });
    const http = scripted(() => new Response("nope", { status: 503 }));
    expect(await new McpClient({ url: "https://x.test", session: false, fetchImpl: http.fetchImpl }).callTool("t", {})).toMatchObject({
      type: "failed",
      transient: true,
    });
    const junk = scripted(() => new Response("<html>hello</html>"));
    expect(await new McpClient({ url: "https://x.test", session: false, fetchImpl: junk.fetchImpl }).callTool("t", {})).toMatchObject({
      type: "failed",
    });
  });

  test("a thrown fetch becomes failed, not an exception", async () => {
    const fetchImpl = (async () => {
      throw new Error("connection reset");
    }) as unknown as typeof fetch;
    expect(await new McpClient({ url: "https://x.test", session: false, fetchImpl }).callTool("t", {})).toMatchObject({
      type: "failed",
      transient: true,
    });
  });

  test("an aborted signal gives failed", async () => {
    const { fetchImpl } = scripted((s) => new Response(rpcReply(s.body.id, toolResult({}))));
    const c = new McpClient({ url: "https://x.test", session: false, fetchImpl });
    const ctl = new AbortController();
    ctl.abort();
    expect(await c.callTool("t", {}, ctl.signal)).toMatchObject({ type: "failed", detail: "aborted or timed out" });
  });
});

describe("McpClient with a session", () => {
  function sessionServer(options: { expireOnce?: boolean } = {}) {
    let expired = !options.expireOnce;
    let counter = 0;
    return scripted((s) => {
      if (s.method === "initialize") {
        counter++;
        return new Response(rpcReply(s.body.id, { protocolVersion: "2025-06-18" }), { headers: { "mcp-session-id": `sess-${counter}` } });
      }
      if (s.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (!expired) {
        expired = true;
        return new Response("session not found", { status: 404 });
      }
      return new Response(rpcReply(s.body.id, toolResult({ session: s.headers["mcp-session-id"] })));
    });
  }

  test("initialize, initialized, then the call carries the session id", async () => {
    const { seen, fetchImpl } = sessionServer();
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    expect(await c.callTool("t", {})).toEqual({ type: "ok", value: { session: "sess-1" } });
    expect(seen.map((s) => s.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(seen[1]!.headers["mcp-session-id"]).toBe("sess-1");
  });

  test("the session is reused", async () => {
    const { seen, fetchImpl } = sessionServer();
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    await c.callTool("t", {});
    await c.callTool("t", {});
    expect(seen.filter((s) => s.method === "initialize")).toHaveLength(1);
  });

  test("concurrent first calls share one initialize", async () => {
    const { seen, fetchImpl } = sessionServer();
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    await Promise.all([c.callTool("t", {}), c.callTool("t", {})]);
    expect(seen.filter((s) => s.method === "initialize")).toHaveLength(1);
  });

  test("a 404 on the call starts a new session once and retries", async () => {
    const { seen, fetchImpl } = sessionServer({ expireOnce: true });
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    expect(await c.callTool("t", {})).toEqual({ type: "ok", value: { session: "sess-2" } });
    expect(seen.filter((s) => s.method === "initialize")).toHaveLength(2);
  });

  test("a failing initialize is reported and not cached", async () => {
    let up = false;
    const { fetchImpl } = scripted((s) => {
      if (!up) return new Response("down", { status: 503 });
      if (s.method === "initialize") return new Response(rpcReply(s.body.id, {}), { headers: { "mcp-session-id": "s" } });
      if (s.method === "notifications/initialized") return new Response(null, { status: 202 });
      return new Response(rpcReply(s.body.id, toolResult({ fine: true })));
    });
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    expect(await c.callTool("t", {})).toMatchObject({ type: "failed", transient: true });
    up = true;
    expect(await c.callTool("t", {})).toEqual({ type: "ok", value: { fine: true } });
  });

  test("warm opens the session", async () => {
    const { seen, fetchImpl } = sessionServer();
    await new McpClient({ url: "https://x.test", session: true, fetchImpl }).warm();
    expect(seen.map((s) => s.method)).toEqual(["initialize", "notifications/initialized"]);
  });
});

const reply = (status: number, text = "", headers: Record<string, string> = {}) => ({ status, text, headers: new Headers(headers) });

describe("ambiguous limits are throttled, not quota", () => {
  test.each([
    "Rate limit exceeded. Credits are replenished daily.",
    "Too many requests, your monthly plan allows bursts of 5 a second",
    "slow down: rate limit of 10 requests per minute reached",
  ])("%s", (text) => {
    expect(classifyErrorText(text)).toMatchObject({ type: "throttled" });
    expect(classifyHttp(reply(429, text))).toMatchObject({ type: "throttled" });
  });
  test.each(["Free credits exhausted", "Quota exceeded for this month", "monthly_cap_reached", "Daily limit reached", "insufficient credits"])(
    "%s is quota",
    (text) => {
      expect(classifyErrorText(text)).toMatchObject({ type: "quota" });
      expect(classifyHttp(reply(429, text))).toMatchObject({ type: "quota" });
    },
  );
});

describe("HTTP statuses about the request", () => {
  test("400, 404 and 422 are rejected; 401 and 403 stay permanent failures", () => {
    for (const status of [400, 404, 422]) expect(classifyHttp(reply(status, "bad"))).toMatchObject({ type: "rejected" });
    for (const status of [401, 403]) expect(classifyHttp(reply(status))).toMatchObject({ type: "failed", transient: false });
  });
  test("a stateless server's 404 is rejected, with no retry", async () => {
    const { seen, fetchImpl } = scripted(() => new Response("no such tool", { status: 404 }));
    const c = new McpClient({ url: "https://x.test", session: false, fetchImpl });
    expect(await c.callTool("t", {})).toMatchObject({ type: "rejected" });
    expect(seen).toHaveLength(1);
  });
});

describe("session invalidated by the server", () => {
  function server(rejectWith: number, rejects: number) {
    let counter = 0;
    let left = rejects;
    return scripted((s) => {
      if (s.method === "initialize") {
        counter++;
        return new Response(rpcReply(s.body.id, {}), { headers: { "mcp-session-id": `sess-${counter}` } });
      }
      if (s.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (left > 0 && s.headers["mcp-session-id"] !== undefined) {
        left--;
        return new Response("bad session", { status: rejectWith });
      }
      return new Response(rpcReply(s.body.id, toolResult({ session: s.headers["mcp-session-id"] })));
    });
  }

  test("a 400 on a call that carried the session header starts a new session once and retries", async () => {
    const { seen, fetchImpl } = server(400, 1);
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    expect(await c.callTool("t", {})).toEqual({ type: "ok", value: { session: "sess-2" } });
    expect(seen.filter((s) => s.method === "initialize")).toHaveLength(2);
  });

  test("still refused on the new session: rejected, no third try", async () => {
    const { seen, fetchImpl } = server(400, 5);
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    expect(await c.callTool("t", {})).toMatchObject({ type: "rejected" });
    expect(seen.filter((s) => s.method === "tools/call")).toHaveLength(2);
    expect(seen.filter((s) => s.method === "initialize")).toHaveLength(2);
  });

  test("two calls refused on the same old session start one new session, not two", async () => {
    const { seen, fetchImpl } = server(404, 2);
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    await c.warm();
    const both = await Promise.all([c.callTool("t", {}), c.callTool("t", {})]);
    expect(both.map((r) => r.type)).toEqual(["ok", "ok"]);
    expect(seen.filter((s) => s.method === "initialize")).toHaveLength(2);
  });
});

describe("a refused session start is a configuration failure", () => {
  test.each([400, 404])("initialize answered %i is failed and not transient", async (status) => {
    const { seen, fetchImpl } = scripted(() => new Response("no such path", { status }));
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    expect(await c.callTool("t", {})).toMatchObject({ type: "failed", transient: false });
    expect(seen.map((s) => s.method)).toEqual(["initialize"]);
  });

  test("notifications/initialized answered 404 is failed and not transient", async () => {
    const { fetchImpl } = scripted((s) => {
      if (s.method === "initialize") return new Response(rpcReply(s.body.id, {}), { headers: { "mcp-session-id": "s" } });
      return new Response("gone", { status: 404 });
    });
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    expect(await c.callTool("t", {})).toMatchObject({ type: "failed", transient: false });
  });

  test("a server error on initialize stays transient", async () => {
    const { fetchImpl } = scripted(() => new Response("down", { status: 503 }));
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    expect(await c.callTool("t", {})).toMatchObject({ type: "failed", transient: true });
  });
});

describe("shared connections are not tied to one caller", () => {
  /** Initialize takes `ms`; every request honours its abort signal. */
  function slowInit(ms: number) {
    const seen: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      seen.push(body.method);
      const signal = init.signal;
      if (body.method === "initialize") {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, ms);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          });
        });
        return new Response(rpcReply(body.id, {}), { headers: { "mcp-session-id": "s" } });
      }
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return new Response(rpcReply(body.id, toolResult({ fine: true })));
    }) as unknown as typeof fetch;
    return { seen, fetchImpl };
  }

  test("the first caller aborting while initialize runs does not fail the second", async () => {
    const { seen, fetchImpl } = slowInit(80);
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl });
    const first = new AbortController();
    const a = c.callTool("t", {}, first.signal);
    const b = c.callTool("t", {}, new AbortController().signal);
    setTimeout(() => first.abort(), 20);
    expect(await b).toEqual({ type: "ok", value: { fine: true } });
    expect((await a).type).not.toBe("ok");
    expect(seen.filter((m) => m === "initialize")).toHaveLength(1);
  });

  test("an initialize that hangs ends under its own timeout, and the next call tries again", async () => {
    let hang = true;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      if (body.method === "initialize" && hang) {
        await new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      }
      if (body.method === "initialize") return new Response(rpcReply(body.id, {}), { headers: { "mcp-session-id": "s" } });
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return new Response(rpcReply(body.id, toolResult({ fine: true })));
    }) as unknown as typeof fetch;
    const c = new McpClient({ url: "https://x.test", session: true, fetchImpl, ownTimeoutMs: 50 });
    const t0 = performance.now();
    expect(await c.callTool("t", {})).toMatchObject({ type: "failed", transient: true });
    expect(performance.now() - t0).toBeLessThan(500);
    hang = false;
    expect(await c.callTool("t", {})).toEqual({ type: "ok", value: { fine: true } });
  });

  test("warm has a timeout of its own, for session and stateless servers alike", async () => {
    const hangs = (async (_url: string, init: RequestInit) => {
      await new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      return new Response("");
    }) as unknown as typeof fetch;
    for (const session of [true, false]) {
      const t0 = performance.now();
      await new McpClient({ url: "https://x.test", session, fetchImpl: hangs, ownTimeoutMs: 50 }).warm();
      expect(performance.now() - t0).toBeLessThan(500);
    }
  });
});
