import { describe, expect, test } from "bun:test";
import { fetchJson, fetchReply, fetchText, jsonObject, parseJsonBody, warmConnection } from "./http.ts";
import { json, stubFetch } from "./stub.ts";

// synthetic: every reply below is written to exercise the transport helpers (a status, a header or a body at a time), none is copied from a service
describe("fetchText", () => {
  test("returns the body of a 2xx reply and sends the user agent", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("hello"));
    expect(await fetchText("https://x.test/a", { fetchImpl })).toMatchObject({ type: "ok", text: "hello" });
    expect(calls[0]!.headers["user-agent"]).toBe("search-router/0.1.0");
  });

  // guessed (not recorded): a 429 with Retry-After in seconds, the form RFC 9110 defines; the body "monthly quota exhausted" is synthetic
  test("429 is throttled with Retry-After, and quota when the body says so", async () => {
    const throttled = stubFetch(() => new Response("Too Many Requests", { status: 429, headers: { "retry-after": "30" } }));
    expect(await fetchText("https://x.test", { fetchImpl: throttled.fetchImpl })).toMatchObject({ type: "throttled", retryAfterMs: 30_000 });
    const quota = stubFetch(() => new Response("monthly quota exhausted", { status: 429 }));
    expect(await fetchText("https://x.test", { fetchImpl: quota.fetchImpl })).toMatchObject({ type: "quota" });
  });

  test("listed statuses mean quota; 5xx is transient; other 4xx is not", async () => {
    const s432 = stubFetch(() => new Response("plan limit", { status: 432 }));
    expect(await fetchText("https://x.test", { fetchImpl: s432.fetchImpl, quotaStatuses: [432] })).toMatchObject({ type: "quota" });
    expect(await fetchText("https://x.test", { fetchImpl: s432.fetchImpl })).toMatchObject({ type: "failed", transient: false });
    const s503 = stubFetch(() => new Response("down", { status: 503 }));
    expect(await fetchText("https://x.test", { fetchImpl: s503.fetchImpl })).toMatchObject({ type: "failed", transient: true });
  });

  test("a permanent status is a failure that is not transient, whatever classifyHttp would say", async () => {
    const s402 = stubFetch(() => new Response("no balance", { status: 402 }));
    expect(await fetchText("https://x.test", { fetchImpl: s402.fetchImpl })).toMatchObject({ type: "quota" });
    expect(await fetchText("https://x.test", { fetchImpl: s402.fetchImpl, permanentStatuses: [402] })).toEqual({
      type: "failed",
      transient: false,
      detail: "HTTP 402: no balance",
    });
  });

  test("network errors and aborts become transient failures", async () => {
    const broken = (async () => {
      throw new Error("boom");
    }) as unknown as typeof fetch;
    expect(await fetchText("https://x.test", { fetchImpl: broken })).toMatchObject({ type: "failed", transient: true });
    const controller = new AbortController();
    controller.abort();
    const aborting = (async () => {
      throw new DOMException("x", "AbortError");
    }) as unknown as typeof fetch;
    expect(await fetchText("https://x.test", { fetchImpl: aborting, signal: controller.signal })).toMatchObject({
      type: "failed",
      detail: "aborted or timed out",
    });
  });

  test("POST sends the body as JSON", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response("ok"));
    await fetchText("https://x.test", { fetchImpl, method: "POST", body: { a: 1 } });
    expect(calls[0]).toMatchObject({ method: "POST", body: { a: 1 } });
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
  });

  test("rejects responses larger than maxBytes", async () => {
    const big = stubFetch(() => new Response("x".repeat(200)));
    expect(await fetchText("https://x.test", { fetchImpl: big.fetchImpl, maxBytes: 100 })).toMatchObject({
      type: "failed",
      transient: true,
      detail: expect.stringContaining("100 bytes"),
    });
    const declared = stubFetch(() => new Response("ok", { headers: { "content-length": "500" } }));
    expect(await fetchText("https://x.test", { fetchImpl: declared.fetchImpl, maxBytes: 100 })).toMatchObject({
      type: "failed",
      transient: true,
    });
  });
});

describe("fetchJson", () => {
  test("parses JSON and flags a non-JSON body", async () => {
    expect(await fetchJson("https://x.test", { fetchImpl: stubFetch(() => json({ a: 1 })).fetchImpl })).toMatchObject({ type: "ok", value: { a: 1 } });
    expect(await fetchJson("https://x.test", { fetchImpl: stubFetch(() => new Response("<html>")).fetchImpl })).toMatchObject({
      type: "failed",
      transient: true,
    });
  });
});

describe("fetchReply", () => {
  test("hands back the status, headers and body of a reply that is not a success", async () => {
    const { fetchImpl } = stubFetch(() => new Response('{"error":"x"}', { status: 404, headers: { "x-ratelimit-remaining": "0" } }));
    const reply = await fetchReply("https://x.test", { fetchImpl });
    expect(reply).toMatchObject({ type: "reply", status: 404, text: '{"error":"x"}' });
    expect(reply.type === "reply" && reply.headers.get("x-ratelimit-remaining")).toBe("0");
  });

  test("network errors, aborts and oversized bodies are failures, not replies", async () => {
    const broken = (async () => {
      throw new Error("boom");
    }) as unknown as typeof fetch;
    expect(await fetchReply("https://x.test", { fetchImpl: broken })).toMatchObject({ type: "failed", transient: true });
    const big = stubFetch(() => new Response("x".repeat(200), { status: 400 }));
    expect(await fetchReply("https://x.test", { fetchImpl: big.fetchImpl, maxBytes: 100 })).toMatchObject({ type: "failed", detail: expect.stringContaining("100 bytes") });
  });
});

describe("parseJsonBody", () => {
  test("parses JSON and reports anything else as a transient failure", () => {
    expect(parseJsonBody('{"a":1}')).toEqual({ type: "ok", value: { a: 1 } });
    expect(parseJsonBody("<html>")).toMatchObject({ type: "failed", transient: true });
  });
});

describe("warmConnection", () => {
  test("one HEAD on the origin, without credentials or a body", async () => {
    const { fetchImpl, calls } = stubFetch(() => new Response(null, { status: 404 }));
    await warmConnection("https://api.example.com/v1/search?q=1", fetchImpl);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://api.example.com", method: "HEAD" });
    expect(Object.keys(calls[0]!.headers)).toEqual(["user-agent"]);
    expect(calls[0]!.body).toBeUndefined();
  });

  test("a service that cannot be reached is not an error", async () => {
    const failing = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    await expect(warmConnection("https://api.example.com/v1", failing)).resolves.toBeUndefined();
  });
});

test("jsonObject accepts objects only", () => {
  expect(jsonObject('{"a":1}')).toEqual({ a: 1 });
  for (const text of ["[1]", "3", "null", "nope", ""]) expect(jsonObject(text)).toBeNull();
});
