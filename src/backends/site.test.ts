import { expect, test } from "bun:test";
import { matchesSite, onSite } from "./site.ts";

// synthetic: addresses written to test the host match, including one that is not a URL and a missing one
test("matches the domain and its subdomains, ignoring www", () => {
  expect(matchesSite("https://arxiv.org/abs/1", "arxiv.org")).toBe(true);
  expect(matchesSite("https://www.arxiv.org/abs/1", "arxiv.org")).toBe(true);
  expect(matchesSite("https://export.arxiv.org/x", "arxiv.org")).toBe(true);
  expect(matchesSite("https://notarxiv.org/x", "arxiv.org")).toBe(false);
  expect(matchesSite("https://example.com/", "arxiv.org")).toBe(false);
  expect(matchesSite(undefined, "arxiv.org")).toBe(false);
  expect(matchesSite("not a url", "arxiv.org")).toBe(false);
  expect(matchesSite("https://anything.test", null)).toBe(true);
});

// synthetic: two results on made-up hosts, to test the site filter
test("onSite keeps everything without a site", () => {
  const raws = [
    { title: "a", url: "https://a.test/1", snippet: "", date: null },
    { title: "b", url: "https://b.test/1", snippet: "", date: null },
  ];
  expect(onSite(raws, null)).toHaveLength(2);
  expect(onSite(raws, "b.test")).toEqual([raws[1]!]);
});
