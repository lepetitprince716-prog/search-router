import { describe, expect, test } from "bun:test";
import { REQUEST } from "../route/fakes.ts";
import { arxivSearchQuery, arxivUrl, createArxiv, parseArxivFeed } from "./arxiv.ts";
import { stubFetch } from "./stub.ts";

const signal = new AbortController().signal;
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

  test("the in-band error entry is about the query: rejected", () => {
    expect(parseArxivFeed(ERROR_FEED, null)).toMatchObject({ type: "rejected" });
  });

  test("search shapes", async () => {
    const out = await createArxiv(stubFetch(() => new Response(FEED)).fetchImpl).search(REQUEST, signal);
    expect(out).toMatchObject({ type: "hits", hits: [{ backend: "arxiv", date: "2023-12-18" }, { date: "2020-05-22" }] });
    expect(await createArxiv(stubFetch(() => new Response('<feed xmlns="x"></feed>')).fetchImpl).search(REQUEST, signal)).toEqual({ type: "empty" });
    expect(await createArxiv(stubFetch(() => new Response("Rate exceeded.", { status: 429 })).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "throttled" });
    expect(await createArxiv(stubFetch(() => new Response(ERROR_FEED)).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "rejected" });
    expect(await createArxiv(stubFetch(() => new Response("oops")).fetchImpl).search(REQUEST, signal)).toMatchObject({ type: "failed", transient: true });
    expect(createArxiv()).toMatchObject({ id: "arxiv", specialties: ["paper"], general: false });
  });
});
