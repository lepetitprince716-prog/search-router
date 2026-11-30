import { describe, expect, test } from "bun:test";
import { READ_RESPONSE, SEARCH_RESPONSE, stubAnswerer } from "../daemon/fakes.ts";
import type { SearchRequest } from "../outcome.ts";
import { CACHE_ENTRIES, parseCacheTtl, withAnswerCache } from "./cache.ts";

const REQUEST: SearchRequest = { query: "Hedged Requests  tail latency", need: "quick", after: null, site: null, newName: null, maxResults: 8 };
const TTL = 300_000;

function setup(capacity = CACHE_ENTRIES) {
  let now = 1_000_000;
  const inner = stubAnswerer();
  const cache = withAnswerCache(inner, TTL, () => now, capacity);
  return { inner, cache, advance: (ms: number) => (now += ms) };
}

describe("withAnswerCache", () => {
  test("the same search within the TTL is answered from the cache, marked with its age; case and spacing of the query do not matter", async () => {
    const { inner, cache, advance } = setup();
    expect(await cache.search(REQUEST)).toEqual(SEARCH_RESPONSE);
    advance(4000);
    expect(await cache.search({ ...REQUEST, query: "  hedged requests tail LATENCY " })).toEqual({ ...SEARCH_RESPONSE, cached: { ageMs: 4000 } });
    expect(inner.searched).toHaveLength(1);
  });

  test("any other field that differs is another search", async () => {
    const { inner, cache } = setup();
    await cache.search(REQUEST);
    for (const other of [{ maxResults: 3 }, { need: "verify" as const }, { site: "example.com" }, { after: "2026-01-01" }, { newName: "Hedge" }]) {
      await cache.search({ ...REQUEST, ...other });
    }
    expect(inner.searched).toHaveLength(6);
  });

  test("an answer older than the TTL is not used", async () => {
    const { inner, cache, advance } = setup();
    await cache.search(REQUEST);
    advance(TTL);
    expect((await cache.search(REQUEST)).cached).toBeUndefined();
    expect(inner.searched).toHaveLength(2);
  });

  test("only answered searches and pages read are kept", async () => {
    let now = 0;
    const inner = stubAnswerer({
      search: async () => ({ ...SEARCH_RESPONSE, verdict: "not_found_in_asked", hits: [] }),
      read: async () => ({ ...READ_RESPONSE, verdict: "unreadable", page: null }),
    });
    let searches = 0;
    let reads = 0;
    const counting = { search: (r: SearchRequest) => (searches++, inner.search(r)), read: (u: string, m?: number) => (reads++, inner.read(u, m)) };
    const cache = withAnswerCache(counting, TTL, () => now);
    await cache.search(REQUEST);
    await cache.search(REQUEST);
    await cache.read("https://example.com/", 500);
    await cache.read("https://example.com/", 500);
    expect([searches, reads]).toEqual([2, 2]);
  });

  test("noCache asks again, and its fresh answer replaces the stored one", async () => {
    const { inner, cache, advance } = setup();
    await cache.search(REQUEST);
    advance(1000);
    expect((await cache.search(REQUEST, { noCache: true })).cached).toBeUndefined();
    expect(inner.options.at(-1)).toEqual({ noCache: true });
    advance(1000);
    expect((await cache.search(REQUEST)).cached).toEqual({ ageMs: 1000 });
    expect(inner.searched).toHaveLength(2);
  });

  test("past the capacity the least recently used answer goes first", async () => {
    const { inner, cache } = setup(2);
    const q = (query: string) => ({ ...REQUEST, query });
    await cache.search(q("a"));
    await cache.search(q("b"));
    await cache.search(q("a"));
    await cache.search(q("c"));
    expect(inner.searched.map((r) => r.query)).toEqual(["a", "b", "c"]);
    await cache.search(q("a"));
    await cache.search(q("b"));
    expect(inner.searched.map((r) => r.query)).toEqual(["a", "b", "c", "b"]);
  });

  test("a page read is kept by its URL and length limit", async () => {
    const { inner, cache, advance } = setup();
    await cache.read("https://example.com/", 500);
    advance(10);
    expect((await cache.read("https://example.com/", 500)).cached).toEqual({ ageMs: 10 });
    await cache.read("https://example.com/", 600);
    await cache.read("https://example.com/");
    expect(inner.read_).toHaveLength(3);
  });
});

describe("parseCacheTtl", () => {
  test("default 300 s, 0 turns the cache off, anything but whole seconds up to a day is refused by name", () => {
    expect(parseCacheTtl(undefined)).toEqual({ ok: true, ttlMs: 300_000 });
    expect(parseCacheTtl(" 0 ")).toEqual({ ok: true, ttlMs: 0 });
    expect(parseCacheTtl("60")).toEqual({ ok: true, ttlMs: 60_000 });
    for (const bad of ["-1", "1.5", "abc", "86401"]) {
      expect(parseCacheTtl(bad)).toMatchObject({ ok: false, error: expect.stringContaining("SEARCH_ROUTER_CACHE_TTL_S") });
    }
  });
});
