import { describe, expect, test } from "bun:test";
import { json, stubFetch } from "../backends/stub.ts";
import { createTinyfishFetchReader, parseTinyfishFetch } from "./tinyfish-fetch.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";
const URL = "https://www.tinyfish.ai/";

// Response sample from https://docs.tinyfish.ai/fetch-api (2026-11-17).
const SAMPLE = {
  results: [
    {
      url: "https://www.tinyfish.ai/",
      final_url: "https://www.tinyfish.ai/",
      title: "TinyFish | Enterprise Web Agent Infrastructure",
      description: "TinyFish provides enterprise infrastructure for AI web agents.",
      language: "en",
      format: "markdown",
      text: "# TinyFish | Enterprise Web Agent Infrastructure\n\nTinyFish provides enterprise infrastructure for AI web agents...\n",
    },
  ],
  errors: [],
};

describe("tinyfish-fetch reader", () => {
  test("is enabled only with a key; it is not called without one", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    expect(createTinyfishFetchReader(() => undefined, stub.fetchImpl).enabled!()).toBe(false);
    expect(createTinyfishFetchReader(() => KEY, stub.fetchImpl).enabled!()).toBe(true);
    expect(await createTinyfishFetchReader(() => undefined, stub.fetchImpl).read(URL, signal)).toMatchObject({ type: "failed", transient: false });
    expect(stub.calls).toHaveLength(0);
  });

  test("posts the URL with X-API-Key and returns the page from the official sample", async () => {
    const stub = stubFetch(() => json(SAMPLE));
    const out = await createTinyfishFetchReader(() => KEY, stub.fetchImpl).read(URL, signal);
    expect(out).toEqual({
      type: "page",
      page: {
        url: URL,
        title: "TinyFish | Enterprise Web Agent Infrastructure",
        text: "# TinyFish | Enterprise Web Agent Infrastructure\n\nTinyFish provides enterprise infrastructure for AI web agents...",
        backend: "tinyfish-fetch",
      },
    });
    const call = stub.calls[0]!;
    expect(call).toMatchObject({ url: "https://api.fetch.tinyfish.ai", method: "POST", body: { urls: [URL], format: "markdown" } });
    expect(call.headers["x-api-key"]).toBe(KEY);
  });

  test("a URL that failed inside an HTTP 200 reply is rejected and the error entry is echoed", async () => {
    const body = { results: [], errors: [{ url: URL, error: { code: "page_not_found", message: "404" } }] };
    const out = await createTinyfishFetchReader(() => KEY, stubFetch(() => json(body)).fetchImpl).read(URL, signal);
    expect(out).toMatchObject({ type: "rejected", detail: expect.stringContaining("page_not_found") });
  });

  test("a result with no text is rejected; a body without results is a transient failure", () => {
    expect(parseTinyfishFetch({ results: [{ url: URL, text: "  " }], errors: [] }, URL)).toMatchObject({ type: "rejected" });
    expect(parseTinyfishFetch({ results: [] }, URL)).toMatchObject({ type: "rejected", detail: "fetch returned nothing: no result" });
    expect(parseTinyfishFetch({}, URL)).toMatchObject({ type: "failed", transient: true });
    expect(parseTinyfishFetch({ results: [{ text: "x", title: " " }] }, URL)).toMatchObject({ type: "page", page: { title: null } });
  });

  test("402 is quota until the next 00:00 UTC, 429 throttled, 401 permanent", async () => {
    const run = async (status: number) =>
      createTinyfishFetchReader(() => KEY, stubFetch(() => json({ error: { code: "x" } }, { status })).fetchImpl).read(URL, signal);
    const quota = await run(402);
    expect(quota).toMatchObject({ type: "quota" });
    expect((quota as { resumeAt: number }).resumeAt % 86_400_000).toBe(0);
    expect(await run(429)).toMatchObject({ type: "throttled" });
    expect(await run(401)).toMatchObject({ type: "failed", transient: false });
  });

  test("metadata", () => {
    expect(createTinyfishFetchReader(() => KEY)).toMatchObject({ id: "tinyfish-fetch", budget: { type: "daily", limit: 1000 } });
  });
});
