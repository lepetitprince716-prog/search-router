import { describe, expect, test } from "bun:test";
import { Ledger } from "../ledger/store.ts";
import { DEFAULT_EXEC_CONFIG } from "../route/execute.ts";
import { REQUEST } from "../route/fakes.ts";
import { search } from "../route/search.ts";
import { loadFixture, replay } from "./fixtures/fixture.ts";
import { request } from "./fixtures/subjects.ts";
import { createHn, hnSearchText, hnUrl, parseHnResults } from "./hn.ts";
import { json, stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const RECORDED = loadFixture(import.meta.dir, "hn", "search");
const REAL = (RECORDED.exchanges[0]!.response.body as { json: unknown }).json;
const STORY = "https://ravendb.net/articles/comparing-sqlite-wal-mode-to-vorons";

// synthetic: an item without an objectID, a story without a link, and markup in story_text
const ODD = {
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
    const raw = parseHnResults(REAL, 10, null)!;
    expect(raw).toHaveLength(10);
    expect(raw[0]).toEqual({
      title: "Comparing SQLite WAL Mode to Voron’s",
      url: "https://news.ycombinator.com/item?id=32737243",
      snippet: `3 points, 0 comments. Link: ${STORY}`,
      date: "2022-09-06T14:02:16Z",
    });
    // an Ask/Show HN story without a link carries its text instead
    expect(raw[3]).toMatchObject({ url: "https://news.ycombinator.com/item?id=38793795" });
    expect(raw[3]!.snippet).toStartWith("5 points, 6 comments. Over the last 12 months, in parallel to using Google BigQuery");
    expect(raw[3]!.snippet).not.toContain("Link:");

    const odd = parseHnResults(ODD, 8, null)!;
    expect(odd).toHaveLength(2);
    expect(odd[0]).toMatchObject({ url: "https://news.ycombinator.com/item?id=11", snippet: "120 points, 45 comments. Link: https://htmx.org/essays" });
    expect(odd[1]!.snippet).toContain("Is it worth it?");
    expect(parseHnResults({}, 8, null)).toBeNull();
  });

  test("site filters on the story link or news.ycombinator.com and survives route-level keepOnSite", async () => {
    expect(parseHnResults(REAL, 10, "ravendb.net")).toMatchObject([{ url: STORY }, { url: STORY }]);
    expect(parseHnResults(REAL, 10, "github.com")).toHaveLength(6);
    expect(parseHnResults(REAL, 10, "news.ycombinator.com")).toHaveLength(10);
    expect(parseHnResults(ODD, 8, "htmx.org")).toMatchObject([{ url: "https://htmx.org/essays" }]);
    expect(parseHnResults(ODD, 8, "news.ycombinator.com")).toHaveLength(2);

    const ledger = new Ledger(":memory:");
    try {
      const baseDeps = { ledger, faults: new Map(), config: DEFAULT_EXEC_CONFIG };
      const byStory = await search(
        { ...REQUEST, query: `${RECORDED.input} opinions`, site: "github.com" },
        { ...baseDeps, backends: [createHn(replay(RECORDED).fetchImpl)] },
      );
      expect(byStory.verdict).toBe("answered");
      expect(byStory.hits).toHaveLength(6);
      expect(byStory.hits.every((h) => new URL(h.url).hostname === "github.com")).toBe(true);
      expect(byStory.hits.map((h) => h.url)).toContain("https://github.com/groue/GRDB.swift#database-pools");

      const byHn = await search(
        { ...REQUEST, query: `${RECORDED.input} opinions`, site: "news.ycombinator.com" },
        { ...baseDeps, backends: [createHn(replay(RECORDED).fetchImpl)] },
      );
      expect(byHn.verdict).toBe("answered");
      expect(byHn.hits).toHaveLength(8);
    } finally {
      ledger.close();
    }
  });

  test("search returns hits, empty, and classifies failures", async () => {
    const ok = replay(RECORDED);
    const out = await createHn(ok.fetchImpl).search(request(RECORDED.input), signal);
    expect(ok.calls.map((c) => c.url)).toEqual([RECORDED.exchanges[0]!.request.url]);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    expect(out.hits.map((h) => [h.url, h.date, h.backend])).toEqual([
      ["https://news.ycombinator.com/item?id=32737243", "2022-09-06", "hn"],
      ["https://news.ycombinator.com/item?id=32845595", "2022-09-15", "hn"],
      ["https://news.ycombinator.com/item?id=11258333", "2016-03-10", "hn"],
      ["https://news.ycombinator.com/item?id=38793795", "2023-12-28", "hn"],
      ["https://news.ycombinator.com/item?id=47472965", "2026-03-22", "hn"],
    ]);
    // the markup in story_text is decoded and stripped: the post says "I've", the wire has "I&#x27;ve"
    expect(out.hits[4]!.snippet).toStartWith("5 points, 0 comments. Link: https://github.com/yoloshii/ClawMem So I've been building ClawMem");

    const none = loadFixture(import.meta.dir, "hn", "no-results");
    expect(await createHn(replay(none).fetchImpl).search(request(none.input), signal)).toEqual({ type: "empty" });
    // guessed (not recorded): https://hn.algolia.com/api documents a per-IP hourly limit; 429 is the generic status for it
    expect(await createHn(stubFetch(() => new Response("x", { status: 429 })).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "throttled" });
    // synthetic: a 200 answer without a hits array
    expect(await createHn(stubFetch(() => json({ nope: 1 })).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
  });

  test("metadata: discussion specialist only", () => {
    expect(createHn()).toMatchObject({ id: "hn", specialties: ["discussion"], general: false, budget: { type: "unmetered" } });
  });
});
