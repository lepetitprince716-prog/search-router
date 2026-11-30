import { describe, expect, test } from "bun:test";
import type { ReadResponse } from "./read.ts";
import { readView } from "./view.ts";

const PAGE: ReadResponse = {
  verdict: "read",
  page: { url: "https://e.example.com/p", title: "T", text: "body", backend: "jina", excerpt: false, truncated: false },
  asked: [{ backend: "jina", outcome: "page", latencyMs: 9 }],
  warnings: [],
  elapsedMs: 10,
};

describe("readView", () => {
  test("a read page gives url, title and text, and marks excerpt, truncation and warnings only when they apply", () => {
    expect(readView(PAGE, "https://e.example.com/p")).toEqual({ verdict: "read", url: "https://e.example.com/p", title: "T", text: "body" });
    const marked = readView(
      { ...PAGE, page: { ...PAGE.page!, title: null, excerpt: true, truncated: true }, warnings: ["injection_sanitized"] },
      "https://e.example.com/p",
    );
    expect(marked).toEqual({ verdict: "read", url: "https://e.example.com/p", text: "body", excerpt: true, truncated: true, warnings: ["injection_sanitized"] });
  });

  test("a page from the answer cache is marked cached", () => {
    expect(readView({ ...PAGE, cached: { ageMs: 5 } }, "https://e.example.com/p").cached).toBe(true);
    expect(readView(PAGE, "https://e.example.com/p")).not.toHaveProperty("cached");
  });

  test("an unreadable answer names the url asked for and how each reader ended", () => {
    const v = readView({ ...PAGE, verdict: "unreadable", page: null, asked: [{ backend: "jina", outcome: "rejected", latencyMs: 3 }] }, "https://e.example.com/gone");
    expect(v).toEqual({ verdict: "unreadable", url: "https://e.example.com/gone", asked: { jina: "rejected" } });
  });
});
