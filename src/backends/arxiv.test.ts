import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { arxivSearchQuery, arxivUrl, createArxiv, parseArxivFeed } from "./arxiv.ts";
import { loadFixture, replay, type Fixture } from "./fixtures/fixture.ts";
import { request } from "./fixtures/subjects.ts";
import { stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
const RECORDED = loadFixture(import.meta.dir, "arxiv", "search");
const NONE = loadFixture(import.meta.dir, "arxiv", "no-results");
const REJECTED = loadFixture(import.meta.dir, "arxiv", "punctuation-only");
const textOf = (fixture: Fixture) => (fixture.exchanges[0]!.response.body as { text: string }).text;
const REAL = textOf(RECORDED);

// synthetic: a title and a summary wrapped over several lines, entities, the http scheme and a second entry
const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>ArXiv Query</title>
  <entry>
    <id>http://arxiv.org/abs/2312.10997v5</id>
    <published>2023-12-18T16:46:03Z</published>
    <title>Retrieval-Augmented Generation
  for Large Language Models: A Survey</title>
    <summary>  Large Language Models &amp; RAG &lt;survey&gt; summary.
  </summary>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2005.11401v4</id>
    <published>2020-05-22T00:00:00Z</published>
    <title>RAG for Knowledge-Intensive Tasks</title>
    <summary>Second.</summary>
  </entry>
</feed>`;
// guessed (not recorded): https://info.arxiv.org/help/api/user-manual.html (the section on errors: an Atom entry under
// /api/errors#<kind>); the real answer to a request with no query is a 400, see the `punctuation-only` sample
const ERROR_FEED = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/api/errors#incorrect_id_format</id><title>Error</title><summary>incorrect id format</summary></entry></feed>`;

describe("arxiv", () => {
  test("query joins terms with AND and drops filler words", () => {
    expect(arxivSearchQuery("retrieval augmented generation survey paper", null)).toBe(
      "all:retrieval AND all:augmented AND all:generation AND all:survey",
    );
    expect(arxivSearchQuery('the "tail at scale" latency', null)).toBe('all:"tail at scale" AND all:latency');
    expect(arxivSearchQuery("the of", null)).toBe("all:the AND all:of");
    expect(arxivSearchQuery("rag", "2025-02-03")).toBe("all:rag AND submittedDate:[202502030000 TO 209912312359]");
  });

  test("url", () => {
    const url = new URL(arxivUrl({ ...REQUEST, query: "rag", maxResults: 3 }));
    expect(url.origin + url.pathname).toBe("https://export.arxiv.org/api/query");
    expect(url.searchParams.get("search_query")).toBe("all:rag");
    expect(url.searchParams.get("max_results")).toBe("6");
  });

  test("a date filter is a standalone clause when the query has no terms", () => {
    const url = new URL(arxivUrl({ ...REQUEST, query: "???", after: "2024-01-01" }));
    expect(url.searchParams.get("search_query")).toBe("submittedDate:[202401010000 TO 209912312359]");
  });

  test("parses the entries of a recorded answer: scheme, dates, decoded entities", () => {
    const raw = parseArxivFeed(REAL, null);
    if (!Array.isArray(raw)) throw new Error("expected entries");
    expect(raw).toHaveLength(10);
    expect(raw[0]).toMatchObject({
      title: '"All You Need" is Not All You Need for a Paper Title: On the Origins of a Scientific Meme',
      url: "https://arxiv.org/abs/2512.19700v1",
      date: "2025-12-03T17:36:45Z",
    });
    expect(raw[0]!.snippet).toStartWith("The 2017 paper ''Attention Is All You Need'' introduced the Transformer architecture");
    expect(raw[0]!.snippet).toContain("exponential growth ($R^2$ > 0.994)");
    // a revised paper: the date is the first submission, not the revision (updated 2024-11-14T11:27:41Z)
    expect(raw[2]).toMatchObject({ url: "https://arxiv.org/abs/2410.05767v2", date: "2024-10-08T07:48:34Z" });
    expect(raw[4]).toMatchObject({ url: "https://arxiv.org/abs/2604.21816v1", date: "2026-04-23T16:10:00Z" });
    expect(raw[4]!.snippet).toContain("(47.3k -> 2.4k)");
    expect(raw.every((hit) => String(hit.url).startsWith("https://arxiv.org/abs/") && /^\d{4}-\d\d-\d\dT/.test(String(hit.date)))).toBe(true);
    expect(parseArxivFeed(REAL, "arxiv.org")).toHaveLength(10);
    expect(parseArxivFeed(REAL, "example.com")).toEqual([]);
    expect(parseArxivFeed(textOf(NONE), null)).toEqual([]);
  });

  test("parses entries, decoding entities and normalising whitespace and scheme", () => {
    const raw = parseArxivFeed(FEED, null);
    expect(raw).toEqual([
      {
        title: "Retrieval-Augmented Generation for Large Language Models: A Survey",
        url: "https://arxiv.org/abs/2312.10997v5",
        snippet: "Large Language Models & RAG <survey> summary.",
        date: "2023-12-18T16:46:03Z",
      },
      { title: "RAG for Knowledge-Intensive Tasks", url: "https://arxiv.org/abs/2005.11401v4", snippet: "Second.", date: "2020-05-22T00:00:00Z" },
    ]);
    expect(parseArxivFeed("<html>nope</html>", null)).toBeNull();
    expect(parseArxivFeed(FEED, "example.com")).toEqual([]);
  });

  test("out-of-range numeric entities are left intact without losing the entry", () => {
    const feed = FEED.replace("Second.", "&#x110000; &#1114112; &#x1f680; &#65;");
    const raw = parseArxivFeed(feed, null);
    expect(Array.isArray(raw) && raw.map((hit) => hit.snippet)).toEqual([
      "Large Language Models & RAG <survey> summary.",
      "&#x110000; &#1114112; 🚀 A",
    ]);
  });

  test("the in-band error entry is about the query: rejected", () => {
    expect(REJECTED.exchanges[0]!.response.status).toBe(400);
    expect(parseArxivFeed(textOf(REJECTED), null)).toEqual({
      type: "rejected",
      detail: "arxiv error: Either a search_query or id_list must be specified for the classic API.",
    });
    expect(parseArxivFeed(ERROR_FEED, null)).toMatchObject({ type: "rejected" });
  });

  test("search shapes", async () => {
    const ok = replay(RECORDED);
    const out = await createArxiv(ok.fetchImpl).search(request(RECORDED.input), signal);
    expect(ok.calls.map((c) => c.url)).toEqual([RECORDED.exchanges[0]!.request.url]);
    if (out.type !== "hits") throw new Error(`expected hits, got ${out.type}`);
    expect(out.hits.map((h) => [h.url, h.date, h.backend])).toEqual([
      ["https://arxiv.org/abs/2512.19700v1", "2025-12-03", "arxiv"],
      ["https://arxiv.org/abs/2112.05993v1", "2021-12-11", "arxiv"],
      ["https://arxiv.org/abs/2410.05767v2", "2024-10-08", "arxiv"],
      ["https://arxiv.org/abs/2601.06793v2", "2026-01-11", "arxiv"],
      ["https://arxiv.org/abs/2604.21816v1", "2026-04-23", "arxiv"],
    ]);

    const none = replay(NONE);
    expect(await createArxiv(none.fetchImpl).search(request(NONE.input), signal)).toEqual({ type: "empty" });
    expect(none.calls.map((c) => c.url)).toEqual([NONE.exchanges[0]!.request.url]);

    const refused = replay(REJECTED);
    expect(await createArxiv(refused.fetchImpl).search(request(REJECTED.input), signal)).toMatchObject({ type: "rejected" });
    expect(refused.calls.map((c) => c.url)).toEqual([REJECTED.exchanges[0]!.request.url]);

    // guessed (not recorded): the adapter header says shared addresses often get HTTP 429 (user manual: one request per three seconds)
    expect(await createArxiv(stubFetch(() => new Response("Rate exceeded.", { status: 429 })).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "throttled" });
    expect(await createArxiv(stubFetch(() => new Response(ERROR_FEED)).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "rejected" });
    // synthetic: a 200 answer that is not an Atom feed
    expect(await createArxiv(stubFetch(() => new Response("oops")).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
    expect(createArxiv()).toMatchObject({ id: "arxiv", specialties: ["paper"], general: false });
  });
});
