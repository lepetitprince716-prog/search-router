import { describe, expect, test } from "bun:test";
import { makeHit, makeHits, toIsoDate } from "./hit.ts";

describe("toIsoDate", () => {
  test.each([
    ["2026-03-04", "2026-03-04"],
    ["2026-03-04T10:20:30Z", "2026-03-04"],
    ["Mar 4, 2026", "2026-03-04"],
    ["", null],
    ["yesterday", null],
    ["2026-13-45", null],
    [undefined, null],
    [null, null],
    [5, null],
  ] as [unknown, string | null][])("%p -> %p", (input, out) => {
    expect(toIsoDate(input)).toBe(out);
  });
});

describe("makeHit", () => {
  test("normalises and truncates", () => {
    const h = makeHit({ title: "  A \n title ", url: "https://e.com/a", snippet: "x".repeat(900), date: "2026-01-02T00:00:00Z" }, "b")!;
    expect(h.title).toBe("A title");
    expect(h.snippet.length).toBe(500);
    expect(h.snippet.endsWith("…")).toBe(true);
    expect(h.date).toBe("2026-01-02");
    expect(h.backend).toBe("b");
  });
  test("title and snippet come out as visible plain text", () => {
    const h = makeHit({ title: "<b>Fast\u200b JSON</b>", url: "https://a.example/x", snippet: "Parse &amp; <span hidden>secret</span>serialize.", date: null }, "b")!;
    expect(h.title).toBe("Fast JSON");
    expect(h.snippet).toBe("Parse & serialize.");
  });
  test("a snippet is cleaned before it is cut, so markup does not take its room", () => {
    const h = makeHit({ title: "t", url: "https://a.example/x", snippet: `<span style="display:none">${"x".repeat(600)}</span>visible`, date: null }, "b")!;
    expect(h.snippet).toBe("visible");
  });
  test("a title that cleans to nothing falls back to the host", () => {
    expect(makeHit({ title: "<span></span>\u200b", url: "https://a.example/x", snippet: "text", date: null }, "b")?.title).toBe("a.example");
  });
  test("falls back to the host for a missing title", () => {
    expect(makeHit({ title: "", url: "https://e.com/a", snippet: undefined, date: undefined }, "b")?.title).toBe("e.com");
  });
  test("rejects unusable URLs", () => {
    for (const url of ["", "not a url", "javascript:alert(1)", "ftp://e.com/x", 5]) {
      expect(makeHit({ title: "t", url, snippet: "", date: null }, "b")).toBeNull();
    }
  });
  test("makeHits drops bad ones and respects the limit", () => {
    const raws = [
      { title: "a", url: "https://e.com/1", snippet: "", date: null },
      { title: "b", url: "bad", snippet: "", date: null },
      { title: "c", url: "https://e.com/3", snippet: "", date: null },
      { title: "d", url: "https://e.com/4", snippet: "", date: null },
    ];
    expect(makeHits(raws, "b", 2).map((h) => h.title)).toEqual(["a", "c"]);
  });
});
