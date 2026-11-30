import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeKeyFile } from "./keyfile.ts";
import { createKeyStore } from "./store.ts";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "search-router-store-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function home(content?: string): string {
  const dir = mkdtempSync(join(root, "home-"));
  if (content !== undefined) writeFileSync(join(dir, "keys.env"), content);
  return dir;
}

describe("key store", () => {
  test("the environment variable beats the file", () => {
    const store = createKeyStore({ env: (n) => (n === "TAVILY_API_KEY" ? "test-key-env" : undefined), home: home("TAVILY_API_KEY=test-key-file\nEXA_API_KEY=test-key-111\n") });
    expect(store.get("TAVILY_API_KEY")).toBe("test-key-env");
    expect(store.status("TAVILY_API_KEY")).toEqual({ name: "TAVILY_API_KEY", source: "env", length: 12 });
    expect(store.get("EXA_API_KEY")).toBe("test-key-111");
    expect(store.status("EXA_API_KEY")).toEqual({ name: "EXA_API_KEY", source: "file", length: 12 });
  });

  test("an empty environment variable falls through to the file", () => {
    const store = createKeyStore({ env: () => "", home: home("TAVILY_API_KEY=test-key-file\n") });
    expect(store.status("TAVILY_API_KEY").source).toBe("file");
  });

  test("a name in neither place is unset, a missing file is not an error", () => {
    const store = createKeyStore({ env: () => undefined, home: home() });
    expect(store.get("TAVILY_API_KEY")).toBeUndefined();
    expect(store.status("TAVILY_API_KEY")).toEqual({ name: "TAVILY_API_KEY", source: "unset", length: 0 });
  });

  test("statuses lists every known name once and never carries a value", () => {
    const store = createKeyStore({ env: () => undefined, home: home("TAVILY_API_KEY=test-key-000\n") });
    const all = store.statuses();
    expect(all.map((s) => s.name)).toEqual([
      "TAVILY_API_KEY",
      "EXA_API_KEY",
      "PARALLEL_API_KEY",
      "TINYFISH_API_KEY",
      "DEEPSEEK_API_KEY",
      "GEMINI_API_KEY",
      "JEV_API_KEY",
      "OPENROUTER_API_KEY",
      "GITHUB_TOKEN",
      "STACKEXCHANGE_KEY",
      "CONTEXT7_API_KEY",
      "OPENALEX_API_KEY",
      "SEMANTIC_SCHOLAR_API_KEY",
      "JINA_API_KEY",
      "QIANFAN_API_KEY",
      "BOCHA_API_KEY",
    ]);
    expect(JSON.stringify(all)).not.toContain("test-key-000");
  });

  test("an alias is read after the name: the environment first, then the file", () => {
    const fileAlias = createKeyStore({ env: () => undefined, home: home("TYPESAFE_API_KEY=test-key-aaa\n") });
    expect(fileAlias.get("JEV_API_KEY")).toBe("test-key-aaa");
    expect(fileAlias.status("JEV_API_KEY")).toEqual({ name: "JEV_API_KEY", source: "file", length: 12 });

    const envAlias = createKeyStore({ env: (n) => (n === "TYPESAFE_API_KEY" ? "test-key-env" : undefined), home: home("JEV_API_KEY=test-key-file\n") });
    expect(envAlias.get("JEV_API_KEY")).toBe("test-key-env");

    const both = createKeyStore({ env: () => undefined, home: home("TYPESAFE_API_KEY=test-key-aaa\nJEV_API_KEY=test-key-bbb\n") });
    expect(both.get("JEV_API_KEY")).toBe("test-key-bbb");
  });

  test("a change to the file is seen by a store that already read it", () => {
    const dir = home("TAVILY_API_KEY=test-key-000\n");
    const store = createKeyStore({ env: () => undefined, home: dir });
    expect(store.get("TAVILY_API_KEY")).toBe("test-key-000");
    expect(writeKeyFile(store.path, new Map([["TAVILY_API_KEY", "test-key-111"]]))).toEqual({ ok: true });
    expect(store.get("TAVILY_API_KEY")).toBe("test-key-111");
    expect(writeKeyFile(store.path, new Map([["TAVILY_API_KEY", null]]))).toEqual({ ok: true });
    expect(store.get("TAVILY_API_KEY")).toBeUndefined();
  });
});
