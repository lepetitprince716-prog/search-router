import { describe, expect, test } from "bun:test";
import { loadFixture, replay } from "../backends/fixtures/fixture.ts";
import { stubFetch } from "../backends/stub.ts";
import { createJinaReader, parseJinaMarkdown } from "./jina.ts";

const signal = new AbortController().signal;
const page = loadFixture(import.meta.dir, "jina", "page");
const BODY = (page.exchanges[0]!.response.body as { text: string }).text;

describe("jina reader", () => {
  test("a recorded read is a GET of r.jina.ai/<url> without credentials; the title is the Title header, the text is what follows the marker", async () => {
    const { fetchImpl, calls } = replay(page);
    const out = await createJinaReader(undefined, fetchImpl).read(page.input, signal);
    if (out.type !== "page") throw new Error(`expected a page, got ${out.type}`);

    expect(out.page).toMatchObject({ url: "https://example.com/", title: "Example Domain", backend: "jina" });
    const paragraphs = out.page.text.split("\n\n");
    expect(paragraphs).toHaveLength(7);
    expect(paragraphs[0]).toBe("This domain is for use in documentation examples without needing permission. This is not a service; avoid relying on it for testing and monitoring purposes.");
    expect(paragraphs[1]!.startsWith("هذا النطاق")).toBe(true);
    expect(paragraphs[6]).toBe("[Learn more](https://iana.org/help/example-domains)");
    expect(out.page.text.length).toBe(958);
    expect(out.page.text).not.toMatch(/Title:|URL Source:|Published Time:|Markdown Content:/);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://r.jina.ai/https://example.com/", method: "GET" });
    expect(calls[0]!.headers.accept).toBe("text/plain");
    expect(calls[0]!.headers.authorization).toBeUndefined();
  });

  // synthetic: a body with no `Markdown Content:` marker and no header.
  test("a body without the marker is all text; no title is null", () => {
    expect(parseJinaMarkdown("just text", "https://e.com")).toMatchObject({ type: "page", page: { title: null, text: "just text" } });
  });

  test("an error warning or an empty page is about the page: rejected", () => {
    // guessed (not recorded): the `Warning:` header line Reader puts on an unreachable page, shape from https://jina.ai/reader (measured 2026-11-17).
    const warned = "Title: \n\nURL Source: https://e.com\n\nWarning: Target URL returned error 404: Not Found\n\nMarkdown Content:\nNot found";
    expect(parseJinaMarkdown(warned, "https://e.com")).toMatchObject({ type: "rejected" });
    // synthetic: a marker with only blanks after it.
    expect(parseJinaMarkdown("Title: x\n\nMarkdown Content:\n  \n", "https://e.com")).toMatchObject({ type: "rejected" });
  });

  test("requests r.jina.ai/<url>; 429 is throttled", async () => {
    const stub = stubFetch(() => new Response(BODY));
    expect(await createJinaReader(undefined, stub.fetchImpl).read("https://example.com/a?b=1", signal)).toMatchObject({ type: "page" });
    expect(stub.calls[0]!.url).toBe("https://r.jina.ai/https://example.com/a?b=1");
    // guessed (not recorded): 429 with Retry-After over the keyless limit of 20 requests a minute (https://jina.ai/reader).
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

  // guessed (not recorded): the statuses of Reader over its limit, without balance or with a bad key (https://jina.ai/reader); only the generic HTTP rules are exercised.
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
