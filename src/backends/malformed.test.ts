import { describe, expect, test } from "bun:test";
import { parseParallelFetch } from "../read/parallel-fetch.ts";
import { parseArxivFeed } from "./arxiv.ts";
import { parseExaResults } from "./exa.ts";
import { makeHits, type RawHit } from "./hit.ts";
import { parseHnResults } from "./hn.ts";
import { parseOpenAlexResults } from "./openalex.ts";
import { parseParallelResults } from "./parallel.ts";
import { parseSemanticScholarResults } from "./semantic-scholar.ts";
import { parseTavilyResults } from "./tavily-shared.ts";
import { parseYouResults } from "./you.ts";

// synthetic: array elements that are not objects, mixed with one well-formed item (GOOD carries the field names of every adapter below)
// Every item of a response array is checked before its fields are read: a null, number, string or nested
// array among the results is dropped and the usable items still come through.
const JUNK = [null, 5, "text", [1, 2], undefined, true];
const GOOD = { url: "https://e.com/a", title: "T", content: "c", description: "d", excerpts: ["x"], display_name: "T", id: "https://openalex.org/W1", abstract: "a", objectID: "1" };

function urls(raw: RawHit[] | null): unknown[] {
  expect(raw).not.toBeNull();
  return makeHits(raw!, "x", 20).map((h) => h.url);
}

describe("array elements that are not objects", () => {
  test("you", () => {
    expect(urls(parseYouResults({ results: { web: [...JUNK, GOOD] } }, 8))).toEqual(["https://e.com/a"]);
  });
  test("parallel", () => {
    expect(urls(parseParallelResults({ results: [...JUNK, GOOD] }, 8))).toEqual(["https://e.com/a"]);
  });
  test("tavily", () => {
    expect(urls(parseTavilyResults({ results: [...JUNK, GOOD] }, 8))).toEqual(["https://e.com/a"]);
  });
  test("exa", () => {
    expect(urls(parseExaResults({ results: [...JUNK, GOOD] }, 8))).toEqual(["https://e.com/a"]);
  });
  test("openalex", () => {
    expect(urls(parseOpenAlexResults({ results: [...JUNK, { ...GOOD, doi: "https://doi.org/10/x" }] }, null))).toEqual(["https://doi.org/10/x"]);
  });
  test("semantic-scholar", () => {
    expect(urls(parseSemanticScholarResults({ data: [...JUNK, GOOD] }, null))).toEqual(["https://e.com/a"]);
  });
  test("hn", () => {
    expect(urls(parseHnResults({ hits: [...JUNK, GOOD] }, 8, null))).toEqual(["https://news.ycombinator.com/item?id=1"]);
  });
  test("junk items do not use up the limit", () => {
    expect(urls(parseTavilyResults({ results: [...JUNK, ...JUNK, GOOD] }, 1))).toEqual(["https://e.com/a"]);
  });
  // guessed (not recorded): a Parallel extract result with `full_content`, as the header comment of read/parallel-fetch.ts gives it; the null
  // result is synthetic
  test("the fetch reader", () => {
    expect(parseParallelFetch({ results: [null, { title: "T", full_content: "body" }] }, "https://e.com")).toMatchObject({ type: "page", page: { text: "body" } });
    expect(parseParallelFetch({ results: [null] }, "https://e.com")).toMatchObject({ type: "rejected" });
  });
});

// guessed (not recorded): arXiv's in-band error entry as the feed parser in arxiv.ts reads it (the API manual named in arxiv.ts is
// https://info.arxiv.org/help/api/user-manual.html)
test("arxiv's in-band error entry is about the query: rejected, no cooldown", () => {
  const feed = `<feed><entry><id>http://arxiv.org/api/errors#bad</id><title>Error</title><summary>incorrect syntax</summary></entry></feed>`;
  expect(parseArxivFeed(feed, null)).toMatchObject({ type: "rejected" });
});
