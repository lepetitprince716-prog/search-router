import { describe, expect, test } from "bun:test";
import { loadFixture, replay } from "../backends/fixtures/fixture.ts";
import { json, stubFetch } from "../backends/stub.ts";
import { createTinyfishFetchReader, parseTinyfishFetch } from "./tinyfish-fetch.ts";

const signal = new AbortController().signal;
const KEY = "test-key-not-real";
const URL = "https://www.tinyfish.ai/";
const page = loadFixture(import.meta.dir, "tinyfish-fetch", "page");

// guessed (not recorded): the response sample in https://docs.tinyfish.ai/fetch-api (2026-11-17); the recorded answer is in fixtures/tinyfish-fetch.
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

  test("a recorded read is a POST of the URL as markdown with X-API-Key; the page is the first result", async () => {
    const { fetchImpl, calls } = replay(page);
    const out = await createTinyfishFetchReader(() => KEY, fetchImpl).read(page.input, signal);
    expect(out).toEqual({
      type: "page",
      page: {
        url: "https://example.com/",
        title: "Example Domain",
        text: "This domain is for use in documentation examples without needing permission. This is not a service; avoid relying on it for testing and monitoring purposes.",
        backend: "tinyfish-fetch",
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://api.fetch.tinyfish.ai", method: "POST" });
    expect(calls[0]!.headers["x-api-key"]).toBe(KEY);
    expect(calls[0]!.body).toEqual({ urls: ["https://example.com/"], format: "markdown" });
  });

  test("the text of the documented sample is trimmed of its trailing newline", async () => {
    const out = await createTinyfishFetchReader(() => KEY, stubFetch(() => json(SAMPLE)).fetchImpl).read(URL, signal);
    expect(out).toEqual({
      type: "page",
      page: {
        url: URL,
        title: "TinyFish | Enterprise Web Agent Infrastructure",
        text: "# TinyFish | Enterprise Web Agent Infrastructure\n\nTinyFish provides enterprise infrastructure for AI web agents...",
        backend: "tinyfish-fetch",
      },
    });
  });

  // guessed (not recorded): an `errors[]` entry in an HTTP 200 reply, as described in https://docs.tinyfish.ai/fetch-api; a missing page was not recorded.
  test("a URL that failed inside an HTTP 200 reply is rejected and the error entry is echoed", async () => {
    const body = { results: [], errors: [{ url: URL, error: { code: "page_not_found", message: "404" } }] };
    const out = await createTinyfishFetchReader(() => KEY, stubFetch(() => json(body)).fetchImpl).read(URL, signal);
    expect(out).toMatchObject({ type: "rejected", detail: expect.stringContaining("page_not_found") });
  });

  // synthetic: a result whose text is blank, a body with an empty or missing `results`, and a blank title.
  test("a result with no text is rejected; a body without results is a transient failure", () => {
    expect(parseTinyfishFetch({ results: [{ url: URL, text: "  " }], errors: [] }, URL)).toMatchObject({ type: "rejected" });
    expect(parseTinyfishFetch({ results: [] }, URL)).toMatchObject({ type: "rejected", detail: "fetch returned nothing: no result" });
    expect(parseTinyfishFetch({}, URL)).toMatchObject({ type: "failed", transient: true });
    expect(parseTinyfishFetch({ results: [{ text: "x", title: " " }] }, URL)).toMatchObject({ type: "page", page: { title: null } });
  });

  // guessed (not recorded): the statuses of https://docs.tinyfish.ai/fetch-api; a spent daily allowance cannot be provoked harmlessly.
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
