import { describe, expect, test } from "bun:test";
import { CATALOG, catalogEntry, entryCovering } from "./catalog.ts";
import { detectionError, detectKeyName } from "./detect.ts";
import { isKeyName } from "./names.ts";

// Synthetic values shaped like each provider's keys; none is a real key.
const SAMPLES: Record<string, string> = {
  GEMINI_API_KEY: `AIza${"x".repeat(35)}`,
  OPENROUTER_API_KEY: `sk-or-v1-${"0".repeat(64)}`,
  TAVILY_API_KEY: "tvly-test-0000",
  GITHUB_TOKEN: "github_pat_test_0000",
  CONTEXT7_API_KEY: "ctx7sk-test-0000",
  JINA_API_KEY: "jina_test0000",
  QIANFAN_API_KEY: "bce-v3/ALTAK-test/0000",
};

describe("detectKeyName", () => {
  test("a documented prefix names its provider", () => {
    for (const [name, value] of Object.entries(SAMPLES)) expect(detectKeyName(value)).toEqual({ ok: true, name: name as never });
    expect(detectKeyName("ghp_test0000")).toEqual({ ok: true, name: "GITHUB_TOKEN" });
    expect(detectKeyName(`  ${SAMPLES.TAVILY_API_KEY}  `)).toEqual({ ok: true, name: "TAVILY_API_KEY" });
  });

  test("an undocumented or shared prefix needs the name", () => {
    expect(detectKeyName("sk-0000000000000000")).toEqual({ ok: false, reason: "unknown" });
    expect(detectKeyName("123e4567-e89b-12d3-a456-426614174000")).toEqual({ ok: false, reason: "unknown" });
    expect(detectKeyName(`AIza${"x".repeat(20)}`)).toEqual({ ok: false, reason: "unknown" });
  });

  test("the error text never repeats the value", () => {
    expect(detectionError("unknown")).not.toContain("sk-");
    expect(detectionError("ambiguous")).toContain("more than one provider");
  });
});

describe("catalog", () => {
  test("every entry names a known key, a key page over https, and covers at least one id; ids are unique", () => {
    const ids = new Set<string>();
    for (const entry of CATALOG) {
      expect(isKeyName(entry.key)).toBe(true);
      expect(entry.keyPage.startsWith("https://")).toBe(true);
      expect(entry.covers.length).toBeGreaterThan(0);
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
    }
  });

  test("no two entries claim the same prefix, so detection is never ambiguous today", () => {
    for (const value of Object.values(SAMPLES)) {
      expect(CATALOG.filter((entry) => entry.prefix?.test(value) === true).length).toBe(1);
    }
  });

  test("lookups by id and by covered id", () => {
    expect(catalogEntry("openrouter")?.signIn).toBe("openrouter");
    expect(entryCovering("github-issues")?.key).toBe("GITHUB_TOKEN");
    expect(entryCovering("parallel-fetch")?.key).toBe("PARALLEL_API_KEY");
    expect(entryCovering("hn")).toBeUndefined();
  });
});
