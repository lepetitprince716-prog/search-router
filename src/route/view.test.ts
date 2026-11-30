import { describe, expect, test } from "bun:test";
import type { SearchResponse } from "../outcome.ts";
import { cutAtWord, searchView, VIEW_SNIPPET } from "./view.ts";

const BASE: SearchResponse = {
  verdict: "answered",
  hits: [
    { title: "A", url: "https://a.example.com/", snippet: "short", date: "2026-01-02", backend: "you", relevance: 0.9 },
    { title: "B", url: "https://b.example.com/", snippet: "x ".repeat(400), date: null, backend: "parallel" },
  ],
  classification: { kind: "other", exact: false, recencyDays: null, chinese: false },
  coverage: {
    asked: [
      { backend: "you", outcome: "hits", latencyMs: 5, hitCount: 1, hedged: false },
      { backend: "parallel", outcome: "aborted", latencyMs: 9, hitCount: 0, hedged: true },
    ],
    skipped: [{ backend: "exa", reason: "disabled" }],
  },
  warnings: ["snippet_only", "stale"],
  elapsedMs: 14,
};

describe("searchView", () => {
  test("hits keep title, url, a cut snippet and a date only when known; asked maps backend to outcome", () => {
    const v = searchView(BASE);
    expect(v.hits[0]).toEqual({ title: "A", url: "https://a.example.com/", snippet: "short", date: "2026-01-02" });
    expect(v.hits[1]!.snippet.length).toBeLessThanOrEqual(VIEW_SNIPPET);
    expect("date" in v.hits[1]!).toBe(false);
    expect(v.asked).toEqual({ you: "hits", parallel: "aborted" });
  });

  test("skipped only with not_found_in_asked; warnings without snippet_only; cached marked", () => {
    expect(searchView(BASE)).not.toHaveProperty("skipped");
    expect(searchView(BASE).warnings).toEqual(["stale"]);
    expect(searchView({ ...BASE, warnings: ["snippet_only"] })).not.toHaveProperty("warnings");
    const none = searchView({ ...BASE, verdict: "not_found_in_asked", hits: [] });
    expect(none.skipped).toEqual({ exa: "disabled" });
    expect(searchView({ ...BASE, cached: { ageMs: 1000 } }).cached).toBe(true);
    expect(searchView(BASE)).not.toHaveProperty("cached");
  });

  test("the view is much smaller than the full response it is made from", () => {
    expect(JSON.stringify(searchView(BASE)).length).toBeLessThan(JSON.stringify(BASE).length * 0.7);
  });
});

describe("cutAtWord", () => {
  test("leaves short text, cuts long text at a late space with an ellipsis, and cuts unspaced text at the limit", () => {
    expect(cutAtWord("short", 10)).toBe("short");
    expect(cutAtWord("alpha beta gamma delta", 15)).toBe("alpha beta…");
    const cjk = "中".repeat(50);
    expect(cutAtWord(cjk, 20)).toBe(`${"中".repeat(19)}…`);
  });
});
