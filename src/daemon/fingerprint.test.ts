import { describe, expect, test } from "bun:test";
import { fingerprint, FINGERPRINT_LENGTH, FINGERPRINT_VARS } from "./fingerprint.ts";

const reader = (env: Record<string, string>) => (name: string) => env[name];

describe("fingerprint", () => {
  test("is 12 hex characters and stable for the same variables", () => {
    const env = { HTTPS_PROXY: "http://proxy.invalid:3128", TAVILY_API_KEY: "tvly-secret-value" };
    const a = fingerprint(reader(env));
    expect(a).toMatch(new RegExp(`^[0-9a-f]{${FINGERPRINT_LENGTH}}$`));
    expect(fingerprint(reader({ ...env }))).toBe(a);
  });

  test("changes when any listed variable changes, appears or goes away", () => {
    const base = fingerprint(reader({}));
    const seen = new Set([base]);
    for (const name of FINGERPRINT_VARS) {
      const set = fingerprint(reader({ [name]: "one" }));
      const other = fingerprint(reader({ [name]: "two" }));
      expect(set).not.toBe(base);
      expect(other).not.toBe(set);
      seen.add(set);
    }
    // No two variables with the same value collide either.
    expect(seen.size).toBe(FINGERPRINT_VARS.length + 1);
  });

  test("an empty value counts as unset", () => {
    expect(fingerprint(reader({ SEARCH_ROUTER_PAID: "" }))).toBe(fingerprint(reader({})));
  });

  test("a variable that is not listed does not matter", () => {
    expect(fingerprint(reader({ SEARCH_ROUTER_NO_WARM: "1", HOME_LIKE: "x" }))).toBe(fingerprint(reader({})));
  });

  test("the value never appears in the result", () => {
    const value = "abcdef0123456789";
    for (const name of FINGERPRINT_VARS) {
      const out = fingerprint(reader({ [name]: value }));
      expect(out).not.toContain(value);
      expect(out.length).toBe(FINGERPRINT_LENGTH);
    }
  });

  test("only names from the list are asked for", () => {
    const asked: string[] = [];
    fingerprint((name) => {
      asked.push(name);
      return undefined;
    });
    expect(asked.sort()).toEqual([...FINGERPRINT_VARS].sort());
  });
});
