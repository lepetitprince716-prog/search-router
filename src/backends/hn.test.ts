import { describe, expect, test } from "bun:test";
import { Ledger } from "../ledger/store.ts";
import { DEFAULT_EXEC_CONFIG } from "../route/execute.ts";
import { REQUEST } from "../route/fakes.ts";
import { search } from "../route/search.ts";
import { createHn, hnSearchText, hnUrl, parseHnResults } from "./hn.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const HITS = {
  hits: [
    { objectID: "11", title: "Htmx is fine", url: "https://htmx.org/essays", points: 120, num_comments: 45, created_at: "2026-03-01T10:00:00.000Z" },
    { objectID: "12", title: "Ask HN: htmx?", url: null, points: 5, num_comments: 2, created_at: "2026-03-02T10:00:00.000Z", story_text: "<p>Is it <i>worth</i> it?</p>" },
    { title: "no id" },
  ],
};

describe("hn", () => {
  test("url carries query, story tag and the date floor", () => {
    const url = new URL(hnUrl({ ...REQUEST, query: "htmx opinions", after: "2026-01-01", maxResults: 5 }));
    expect(url.origin + url.pathname).toBe("https://hn.algolia.com/api/v1/search");
    expect(url.searchParams.get("query")).toBe("htmx");
    expect(url.searchParams.get("tags")).toBe("story");
    expect(url.searchParams.get("hitsPerPage")).toBe("10");
    expect(url.searchParams.get("numericFilters")).toBe(`created_at_i>${Date.parse("2026-01-01T00:00:00Z") / 1000}`);
    expect(new URL(hnUrl(REQUEST)).searchParams.has("numericFilters")).toBe(false);
  });

  test("filler and intent words are dropped from the query", () => {
    expect(hnSearchText("is htmx worth it hacker news opinions")).toBe("htmx");
    expect(hnSearchText("htmx vs alpine.js?")).toBe("htmx alpine.js?");
    expect(hnSearchText('what do people think of "tail latency" in Go')).toBe('"tail latency" Go');
    expect(hnSearchText("is it worth it")).toBe("is it worth it");
  });

  test("hits link to the discussion and keep the story link in the snippet", () => {
    const raw = parseHnResults(HITS, 8, null)!;
    expect(raw).toHaveLength(2);
    expect(raw[0]).toMatchObject({ url: "https://news.ycombinator.com/item?id=11", snippet: "120 points, 45 comments. Link: https://htmx.org/essays" });
    expect(raw[1]!.snippet).toContain("Is it worth it?");
    expect(parseHnResults({}, 8, null)).toBeNull();
  });

  test("site filters on the story link or news.ycombinator.com and survives route-level keepOnSite", async () => {
    expect(parseHnResults(HITS, 8, "htmx.org")).toMatchObject([{ url: "https://htmx.org/essays" }]);
    expect(parseHnResults(HITS, 8, "news.ycombinator.com")).toHaveLength(2);

    const ledger = new Ledger(":memory:");
    try {
      const baseDeps = { ledger, faults: new Map(), config: DEFAULT_EXEC_CONFIG };
      const byStory = await search(
        { ...REQUEST, query: "htmx opinions", site: "htmx.org" },
        { ...baseDeps, backends: [createHn(stubFetch(() => json(HITS)).fetchImpl)] },
      );
      expect(byStory.verdict).toBe("answered");
      expect(byStory.hits.map((h) => h.url)).toEqual(["https://htmx.org/essays"]);

      const byHn = await search(
        { ...REQUEST, query: "htmx opinions", site: "news.ycombinator.com" },
        { ...baseDeps, backends: [createHn(stubFetch(() => json(HITS)).fetchImpl)] },
      );
      expect(byHn.verdict).toBe("answered");
      expect(byHn.hits).toHaveLength(2);
    } finally {
      ledger.close();
    }
  });

  test("search returns hits, empty, and classifies failures", async () => {
    const ok = stubFetch(() => json(HITS));
    const out = await createHn(ok.fetchImpl).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "hn", date: "2026-03-01" }, { backend: "hn" }] });
    expect(await createHn(stubFetch(() => json({ hits: [] })).fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
    expect(await createHn(stubFetch(() => new Response("x", { status: 429 })).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "throttled" });
    expect(await createHn(stubFetch(() => json({ nope: 1 })).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
  });

  test("metadata: discussion specialist only", () => {
    expect(createHn()).toMatchObject({ id: "hn", specialties: ["discussion"], general: false, budget: { type: "unmetered" } });
  });
});
