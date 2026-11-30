import { describe, expect, test } from "bun:test";
import { postDecision } from "./transport.ts";

const URL_ = "https://decisions.example.test/v1";

describe("postDecision", () => {
  test("hands back status, headers and parsed body of an error reply", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { code: "safety" } }), { status: 400, headers: { "x-a": "1" } })) as unknown as typeof fetch;
    const reply = await postDecision(URL_, { fetchImpl, headers: {}, body: {}, signal: new AbortController().signal });
    expect("status" in reply && reply.status).toBe(400);
    expect("json" in reply && reply.json).toEqual({ error: { code: "safety" } });
    expect("headers" in reply && reply.headers.get("x-a")).toBe("1");
  });

  test("sends JSON with the router's user agent and the provider's headers", async () => {
    let seen: RequestInit | undefined;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      seen = init;
      return new Response("not json", { status: 200 });
    }) as unknown as typeof fetch;
    const reply = await postDecision(URL_, { fetchImpl, headers: { authorization: "Bearer test-key-000" }, body: { a: 1 }, signal: new AbortController().signal });
    expect("json" in reply && reply.json).toBeUndefined();
    const headers = seen?.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["user-agent"]).toMatch(/^search-router\//);
    expect(headers.authorization).toBe("Bearer test-key-000");
    expect(seen?.body).toBe('{"a":1}');
  });

  test("ends on abort even when fetch ignores the signal", async () => {
    let release = (): void => undefined;
    const fetchImpl = (() =>
      new Promise<Response>((resolve) => {
        release = () => resolve(new Response("{}"));
      })) as unknown as typeof fetch;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const reply = await postDecision(URL_, { fetchImpl, headers: {}, body: {}, signal: controller.signal });
    expect(reply).toEqual({ type: "failed", transient: true, detail: "aborted or timed out" });
    release();
  });

  test("a network error and an oversized reply are transient failures", async () => {
    const broken = (async () => {
      throw new TypeError("connection reset");
    }) as unknown as typeof fetch;
    const failed = await postDecision(URL_, { fetchImpl: broken, headers: {}, body: {}, signal: new AbortController().signal });
    expect(failed).toMatchObject({ type: "failed", transient: true });

    const huge = (async () => new Response("x".repeat(1024 * 1024 + 1))) as unknown as typeof fetch;
    const oversized = await postDecision(URL_, { fetchImpl: huge, headers: {}, body: {}, signal: new AbortController().signal });
    expect(oversized).toMatchObject({ type: "failed", transient: true });
  });
});
