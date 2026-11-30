import { describe, expect, test } from "bun:test";
import { DEFAULT_OPENROUTER_MODELS, parseDecisionProviders, parseOpenRouterModels } from "./settings.ts";

describe("parseDecisionProviders", () => {
  test("unset or empty is gemini, jev, openrouter", () => {
    expect(parseDecisionProviders(undefined)).toEqual({ ok: true, value: ["gemini", "jev", "openrouter"] });
    expect(parseDecisionProviders("")).toEqual({ ok: true, value: ["gemini", "jev", "openrouter"] });
  });

  test("a list sets the order and may leave providers out", () => {
    expect(parseDecisionProviders("openrouter, gemini")).toEqual({ ok: true, value: ["openrouter", "gemini"] });
    expect(parseDecisionProviders("jev")).toEqual({ ok: true, value: ["jev"] });
  });

  test("unknown, repeated, empty entries and an empty list are errors", () => {
    for (const text of ["gemini,openai", "gemini,gemini", "gemini,,jev", " , ", "Gemini"]) {
      const parsed = parseDecisionProviders(text);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain("SEARCH_ROUTER_DECISION_PROVIDERS");
    }
  });
});

describe("parseOpenRouterModels", () => {
  test("unset or empty is the two free Decider models, v1.3 first", () => {
    expect(DEFAULT_OPENROUTER_MODELS).toEqual(["perplexity/pplx-decider-v1.3:free", "perplexity/pplx-decider-flash-v1.3:free"]);
    expect(parseOpenRouterModels(undefined)).toEqual({ ok: true, value: DEFAULT_OPENROUTER_MODELS });
    expect(parseOpenRouterModels("  ")).toEqual({ ok: true, value: DEFAULT_OPENROUTER_MODELS });
  });

  test("a list replaces the models", () => {
    expect(parseOpenRouterModels("perplexity/pplx-decider-flash-v1.3:free, liquid/d1.2")).toEqual({
      ok: true,
      value: ["perplexity/pplx-decider-flash-v1.3:free", "liquid/d1.2"],
    });
  });

  test("an id without a vendor, a repeated id or an empty list is an error", () => {
    for (const text of ["pplx-decider", "a/b,a/b", ",", "a/b c"]) {
      const parsed = parseOpenRouterModels(text);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain("SEARCH_ROUTER_OPENROUTER_MODELS");
    }
  });
});
