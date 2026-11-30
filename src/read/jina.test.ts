import { describe, expect, test } from "bun:test";
import { stubFetch } from "../backends/stub.ts";
import { createJinaReader, parseJinaMarkdown } from "./jina.ts";

const signal = new AbortController().signal;
const BODY = `Title: Example Domain

URL Source: https://example.com/

Published Time: 2026-01-01T00:00:00Z

Markdown Content:
This domain is for use in illustrative examples.

[More information...](https://www.iana.org/domains/example)
`;

describe("jina reader", () => {
  test("parses title and text", () => {
    expect(parseJinaMarkdown(BODY, "https://example.com")).toEqual({
      type: "page",
      page: {
        url: "https://example.com",
        title: "Example Domain",
        text: "This domain is for use in illustrative examples.\n\n[More information...](https://www.iana.org/domains/example)",
        backend: "jina",
      },
    });
  });

  test("a body without the marker is all text; no title is null", () => {
    expect(parseJinaMarkdown("just text", "https://e.com")).toMatchObject({ type: "page", page: { title: null, text: "just text" } });
  });

  test("an error warning or an empty page is about the page: rejected", () => {
    const warned = "Title: \n\nURL Source: https://e.com\n\nWarning: Target URL returned error 404: Not Found\n\nMarkdown Content:\nNot found";
    expect(parseJinaMarkdown(warned, "https://e.com")).toMatchObject({ type: "rejected" });
    expect(parseJinaMarkdown("Title: x\n\nMarkdown Content:\n  \n", "https://e.com")).toMatchObject({ type: "rejected" });
  });

  test("requests r.jina.ai/<url>; 429 is throttled", async () => {
    const stub = stubFetch(() => new Response(BODY));
    expect(await createJinaReader(undefined, stub.fetchImpl).read("https://example.com/a?b=1", signal)).toMatchObject({ type: "page" });
    expect(stub.calls[0]!.url).toBe("https://r.jina.ai/https://example.com/a?b=1");
    const limited = stubFetch(() => new Response("rate", { status: 429, headers: { "retry-after": "20" } }));
    expect(await createJinaReader(undefined, limited.fetchImpl).read("https://example.com", signal)).toMatchObject({ type: "throttled", retryAfterMs: 20_000 });
  });
});

const KEY = "test-key-000";

describe("jina reader key", () => {
  test("the key is an Authorization bearer header, only when set, and read on every call", async () => {
    let key: string | undefined;
    const stub = stubFetch(() => new Response(BODY));
    const reader = createJinaReader(() => key, stub.fetchImpl);
    await reader.read("https://example.com", signal);
    key = KEY;
    await reader.read("https://example.com", signal);
    key = "";
    await reader.read("https://example.com", signal);
    expect(stub.calls.map((c) => c.headers.authorization)).toEqual([undefined, `Bearer ${KEY}`, undefined]);
    expect(stub.calls.every((c) => c.headers.accept === "text/plain" && !c.url.includes(KEY))).toBe(true);
  });

  test("the budget stays unmetered with or without a key", () => {
    expect(createJinaReader(() => KEY).budget).toEqual({ type: "unmetered" });
    expect(createJinaReader().budget).toEqual({ type: "unmetered" });
  });
});

describe("jina reader errors", () => {
  const run = (response: Response) => createJinaReader(() => KEY, stubFetch(() => response).fetchImpl).read("https://example.com", signal);

  test("statuses follow the generic rules", async () => {
    expect(await run(new Response("slow down", { status: 429 }))).toMatchObject({ type: "throttled", retryAfterMs: null });
    expect(await run(new Response("no balance", { status: 402 }))).toMatchObject({ type: "quota" });
    expect(await run(new Response("bad key", { status: 401 }))).toMatchObject({ type: "failed", transient: false });
    expect(await run(new Response("bad key", { status: 403 }))).toMatchObject({ type: "failed", transient: false });
    expect(await run(new Response("bad url", { status: 422 }))).toMatchObject({ type: "rejected" });
    expect(await run(new Response("down", { status: 503 }))).toMatchObject({ type: "failed", transient: true });
  });

  test("a network error is a failure, not an exception", async () => {
    const broken = createJinaReader(undefined, (async () => {
      throw new Error("connection reset");
    }) as unknown as typeof fetch);
    expect(await broken.read("https://example.com", signal)).toMatchObject({ type: "failed", transient: true });
  });
});
