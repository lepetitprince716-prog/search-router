import { describe, expect, test } from "bun:test";
import { parseSearchRequest } from "./request.ts";

describe("parseSearchRequest", () => {
  test("applies defaults", () => {
    const r = parseSearchRequest({ query: "  hedged requests  " });
    expect(r).toEqual({
      ok: true,
      request: { query: "hedged requests", need: "quick", after: null, site: null, newName: null, maxResults: 8 },
    });
  });

  test("accepts every field", () => {
    const r = parseSearchRequest({
      query: "x",
      need: "verify",
      after: "2026-01-31",
      site: "WWW.Example.com",
      newName: "Foo",
      maxResults: "12",
    });
    expect(r).toEqual({
      ok: true,
      request: { query: "x", need: "verify", after: "2026-01-31", site: "example.com", newName: "Foo", maxResults: 12 },
    });
  });

  test.each([
    [{}, "query"],
    [{ query: "  " }, "query"],
    [{ query: 5 }, "query"],
    [{ query: "x", need: "fast" }, "need"],
    [{ query: "x", after: "2026-13-01" }, "after"],
    [{ query: "x", after: "2026-02-30" }, "after"],
    [{ query: "x", after: "yesterday" }, "after"],
    [{ query: "x", site: "https://example.com/a" }, "site"],
    [{ query: "x", maxResults: 0 }, "maxResults"],
    [{ query: "x", maxResults: 21 }, "maxResults"],
    [{ query: "x", maxResults: 2.5 }, "maxResults"],
    [{ query: "x", maxResults: "abc" }, "maxResults"],
  ])("rejects %j", (input, field) => {
    const r = parseSearchRequest(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(field);
  });
});
