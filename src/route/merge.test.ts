import { describe, expect, test } from "bun:test";
import type { Hit } from "../outcome.ts";
import { canonicalUrl, interleave, mergeHits } from "./merge.ts";

const h = (url: string, backend = "a", date: string | null = null): Hit => ({ title: url, url, snippet: "", date, backend });

describe("canonicalUrl", () => {
  test.each([
    ["https://www.Example.com/a/", "example.com/a"],
    ["http://example.com/a", "example.com/a"],
    ["https://example.com/a#frag", "example.com/a"],
    ["https://example.com/a?utm_source=x&utm_medium=y", "example.com/a"],
    ["https://example.com/a?b=2&a=1&UTM_term=z", "example.com/a?a=1&b=2"],
    ["https://example.com", "example.com"],
    ["https://example.com:8080/x", "example.com:8080/x"],
  ])("%s -> %s", (url, key) => {
    expect(canonicalUrl(url)).toBe(key);
  });
  test("a different query parameter is a different page", () => {
    expect(canonicalUrl("https://e.com/a?id=1")).not.toBe(canonicalUrl("https://e.com/a?id=2"));
    expect(canonicalUrl("https://e.com/?a=v%26b%3Dw")).not.toBe(canonicalUrl("https://e.com/?a=v&b=w"));
  });
  test("unparseable input is returned as it is", () => {
    expect(canonicalUrl("not a url")).toBe("not a url");
  });
});

describe("mergeHits", () => {
  test("keeps arrival order and the first of each duplicate", () => {
    const out = mergeHits(
      [h("https://a.com/1", "x"), h("https://b.com/1", "x"), h("http://www.a.com/1/", "y"), h("https://c.com", "y")],
      null,
      10,
    );
    expect(out.map((x) => `${x.backend}:${x.url}`)).toEqual(["x:https://a.com/1", "x:https://b.com/1", "y:https://c.com"]);
  });
  test("caps at the maximum", () => {
    expect(mergeHits([h("https://a.com/1"), h("https://a.com/2"), h("https://a.com/3")], null, 2)).toHaveLength(2);
  });
  test("drops hits dated before `after`, keeps undated ones", () => {
    const out = mergeHits(
      [h("https://a.com/old", "a", "2026-01-01"), h("https://a.com/edge", "a", "2026-02-01"), h("https://a.com/none"), h("https://a.com/new", "a", "2026-03-01")],
      "2026-02-01",
      10,
    );
    expect(out.map((x) => x.url)).toEqual(["https://a.com/edge", "https://a.com/none", "https://a.com/new"]);
  });
});

describe("interleave", () => {
  const key = (hit: Hit) => hit.backend;
  test("takes one from each group in turn, keeping each group's order", () => {
    const merged = interleave([h("a1", "a"), h("a2", "a"), h("a3", "a"), h("b1", "b"), h("b2", "b")], key);
    expect(merged.map((x) => x.url)).toEqual(["a1", "b1", "a2", "b2", "a3"]);
  });
  test("groups appear in order of their first hit; one group is left as it is", () => {
    expect(interleave([h("b1", "b"), h("a1", "a"), h("b2", "b")], key).map((x) => x.url)).toEqual(["b1", "a1", "b2"]);
    expect(interleave([h("a1", "a"), h("a2", "a")], key).map((x) => x.url)).toEqual(["a1", "a2"]);
    expect(interleave([], key)).toEqual([]);
  });
  test("cut after interleaving keeps both groups", () => {
    const eight = (backend: string) => Array.from({ length: 8 }, (_, i) => h(`${backend}${i}`, backend));
    const cut = mergeHits(interleave([...eight("a"), ...eight("b")], key), null, 8);
    expect(new Set(cut.map((x) => x.backend))).toEqual(new Set(["a", "b"]));
  });
});
