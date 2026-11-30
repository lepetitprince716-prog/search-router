import { expect, test } from "bun:test";
import { entryCovering } from "../keys/catalog.ts";
import { createKeyStore } from "../keys/store.ts";
import { allBackends } from "./registry.ts";

const keys = createKeyStore({ env: () => undefined, home: "/nonexistent/search-router-test" });

test("lists every backend once, in registry order", () => {
  expect(allBackends(keys).map((b) => b.id)).toEqual([
    "you",
    "parallel",
    "tavily-keyless",
    "tavily",
    "exa",
    "tinyfish",
    "deepseek",
    "hn",
    "openalex",
    "arxiv",
    "semantic-scholar",
    "stackexchange",
    "github",
    "github-issues",
    "context7",
    "pkg-go",
    "baidu",
    "bocha",
  ]);
});

test("only a backend that is not general narrows itself with fit", () => {
  const narrowed = allBackends(keys).filter((b) => b.fit !== undefined);
  expect(narrowed.map((b) => b.id).sort()).toEqual(["baidu", "bocha", "context7", "github", "pkg-go"]);
  for (const b of narrowed) expect(b.general).toBe(false);
});

test("every backend that reads a key has a catalog entry naming that key", () => {
  const read: string[] = [];
  const spy = createKeyStore({ env: (name) => (read.push(name), undefined), home: "/nonexistent/search-router-test" });
  // tavily-keyless reads the Tavily key only to switch itself off when one is set.
  for (const b of allBackends(spy).filter((x) => x.id !== "tavily-keyless")) {
    read.length = 0;
    b.enabled();
    void b.budget;
    const asked = read.filter((n) => n !== "TYPESAFE_API_KEY");
    for (const name of asked) expect(entryCovering(b.id)?.key).toBe(name as never);
  }
});

test("specialists claim only their own kinds", () => {
  const byId = Object.fromEntries(allBackends(keys).map((b) => [b.id, b]));
  expect(byId.hn!.specialties).toEqual(["discussion"]);
  for (const id of ["openalex", "arxiv", "semantic-scholar"]) expect(byId[id]!.specialties).toEqual(["paper"]);
  expect(byId.exa!.specialties).toEqual(["similar"]);
  for (const id of ["hn", "openalex", "arxiv", "semantic-scholar"]) expect(byId[id]!.general).toBe(false);
  expect(byId.stackexchange!.specialties).toEqual(["error"]);
  expect(byId["github-issues"]!.specialties).toEqual(["error"]);
  expect(byId.github!.specialties).toEqual(["code"]);
  expect(byId["pkg-go"]!.specialties).toEqual(["code"]);
  expect(byId.context7!.specialties).toEqual(["docs"]);
});

test("the keyless Tavily endpoint is off once a Tavily key is set", () => {
  const withKey = createKeyStore({ env: (name) => (name === "TAVILY_API_KEY" ? "test-key-000" : undefined), home: "/nonexistent/search-router-test" });
  const enabled = (store: typeof keys) => Object.fromEntries(allBackends(store).map((b) => [b.id, b.enabled()]));
  expect(enabled(keys)).toMatchObject({ "tavily-keyless": true, tavily: false });
  expect(enabled(withKey)).toMatchObject({ "tavily-keyless": false, tavily: true });
});

test("quality scores: general backends carry the benchmark number, specialists none", () => {
  const quality = Object.fromEntries(allBackends(keys).map((b) => [b.id, b.quality]));
  expect(quality).toEqual({
    you: 74,
    parallel: 73,
    "tavily-keyless": 66,
    tavily: 66,
    exa: 79,
    tinyfish: 71,
    deepseek: 69,
    hn: null,
    openalex: null,
    arxiv: null,
    "semantic-scholar": null,
    stackexchange: null,
    github: null,
    "github-issues": null,
    context7: null,
    "pkg-go": null,
    baidu: null,
    bocha: null,
  });
});
