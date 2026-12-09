import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allBackends } from "../backends/registry.ts";
import { createKeyStore } from "../keys/store.ts";
import { ledgerPath } from "../ledger/home.ts";
import { Ledger } from "../ledger/store.ts";
import { DEFAULT_OPENROUTER_MODELS } from "../decision/settings.ts";
import { createRuntime, parseSettings } from "./runtime.ts";

const REGISTERED = allBackends(createKeyStore({ env: () => undefined, home: "/nonexistent/search-router-test" })).map((b) => b.id);

describe("parseSettings", () => {
  test("defaults", () => {
    const parsed = parseSettings({});
    expect(parsed).toMatchObject({ ok: true, settings: { allowPaid: true, config: { hedgeMs: null, callTimeoutMs: 8000, deadlineMs: 10_000 } } });
  });

  test("the first bad setting is named, in the order faults, timings, paid", () => {
    expect(parseSettings({ SEARCH_ROUTER_FAULTS: "you", SEARCH_ROUTER_HEDGE_MS: "x" })).toMatchObject({ ok: false, error: expect.stringContaining("SEARCH_ROUTER_FAULTS") });
    expect(parseSettings({ SEARCH_ROUTER_HEDGE_MS: "x", SEARCH_ROUTER_PAID: "maybe" })).toMatchObject({ ok: false, error: expect.stringContaining("SEARCH_ROUTER_HEDGE_MS") });
    expect(parseSettings({ SEARCH_ROUTER_PAID: "maybe" })).toMatchObject({ ok: false, error: expect.stringContaining("SEARCH_ROUTER_PAID") });
  });

  test("decision providers and OpenRouter models: the defaults, an order given, and a bad name refused by its setting", () => {
    expect(parseSettings({})).toMatchObject({ ok: true, settings: { decisionOrder: ["gemini", "jev", "openrouter"], openrouterModels: [...DEFAULT_OPENROUTER_MODELS] } });
    expect(parseSettings({ SEARCH_ROUTER_DECISION_PROVIDERS: "openrouter,gemini" })).toMatchObject({ ok: true, settings: { decisionOrder: ["openrouter", "gemini"] } });
    expect(parseSettings({ SEARCH_ROUTER_DECISION_PROVIDERS: "bing" })).toMatchObject({ ok: false, error: expect.stringContaining("SEARCH_ROUTER_DECISION_PROVIDERS") });
    expect(parseSettings({ SEARCH_ROUTER_OPENROUTER_MODELS: "," })).toMatchObject({ ok: false, error: expect.stringContaining("SEARCH_ROUTER_OPENROUTER_MODELS") });
  });

  test("the answer cache TTL: 300 s by default, a value given, a bad one refused by its setting", () => {
    expect(parseSettings({})).toMatchObject({ ok: true, settings: { cacheTtlMs: 300_000 } });
    expect(parseSettings({ SEARCH_ROUTER_CACHE_TTL_S: "0" })).toMatchObject({ ok: true, settings: { cacheTtlMs: 0 } });
    expect(parseSettings({ SEARCH_ROUTER_CACHE_TTL_S: "soon" })).toMatchObject({ ok: false, error: expect.stringContaining("SEARCH_ROUTER_CACHE_TTL_S") });
  });
});

describe("createRuntime", () => {
  let home: string | null = null;
  afterEach(() => {
    if (home !== null) rmSync(home, { recursive: true, force: true });
  });

  test("answers a search from injected faults (every backend forced to fail, no network call), and closes", async () => {
    home = mkdtempSync(join(tmpdir(), "search-router-runtime-"));
    const vars = { SEARCH_ROUTER_HOME: home, SEARCH_ROUTER_FAULTS: REGISTERED.map((id) => `${id}=failed`).join(",") };
    const settings = parseSettings(vars);
    if (!settings.ok) throw new Error(settings.error);
    const runtime = createRuntime(vars, settings.settings);
    const response = await runtime.search({ query: "q", need: "quick", after: null, site: null, newName: null, maxResults: 8 });
    expect(response.verdict).toBe("not_found_in_asked");
    expect(response.coverage.asked.every((a) => a.outcome === "failed")).toBe(true);
    runtime.close();
  });

  test("fault drills use an isolated in-memory ledger and do not write cooldowns to disk", async () => {
    home = mkdtempSync(join(tmpdir(), "search-router-runtime-"));
    const drillVars = { SEARCH_ROUTER_HOME: home, SEARCH_ROUTER_FAULTS: REGISTERED.map((id) => `${id}=quota`).join(",") };
    const settings = parseSettings(drillVars);
    if (!settings.ok) throw new Error(settings.error);
    const runtime = createRuntime(drillVars, settings.settings);
    await runtime.search({ query: "q", need: "quick", after: null, site: null, newName: null, maxResults: 8 });
    runtime.close();

    const disk = new Ledger(ledgerPath({ SEARCH_ROUTER_HOME: home }));
    try {
      expect(disk.cooldowns(Date.now())).toEqual([]);
      expect(disk.summary(0)).toEqual([]);
    } finally {
      disk.close();
    }
  });

  test("a ledger file that is not a database: the runtime keeps one in memory, says so once on stderr, and leaves the file", () => {
    home = mkdtempSync(join(tmpdir(), "search-router-runtime-"));
    const vars = { SEARCH_ROUTER_HOME: home };
    const garbage = "not a database, only text where the SQLite header should be\n".repeat(20);
    writeFileSync(ledgerPath(vars), garbage);
    const settings = parseSettings(vars);
    if (!settings.ok) throw new Error(settings.error);
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      createRuntime(vars, settings.settings).close();
      expect(stderr.mock.calls.map((args) => String(args[0]))).toEqual([expect.stringMatching(/^ledger: could not open .*ledger\.db.*not a database/)]);
    } finally {
      stderr.mockRestore();
    }
    expect(readFileSync(ledgerPath(vars), "utf8")).toBe(garbage);
  });
});

describe("createRuntime and retention", () => {
  const DAY = 86_400_000;
  let home = "";
  afterEach(() => {
    if (home !== "") rmSync(home, { recursive: true, force: true });
    home = "";
  });

  /** A home whose ledger holds one call 70 days old and one a day old, and how many calls it holds when asked. */
  function seeded(): { vars: Record<string, string>; calls: () => number } {
    home = mkdtempSync(join(tmpdir(), "search-router-runtime-"));
    const vars = { SEARCH_ROUTER_HOME: home };
    const seed = new Ledger(ledgerPath(vars));
    for (const age of [70, 1]) seed.record({ ts: Date.now() - age * DAY, backend: "you", outcome: "hits", latencyMs: 5, cost: 0, queryHash: "h" });
    seed.close();
    return {
      vars,
      calls() {
        const ledger = new Ledger(ledgerPath(vars));
        try {
          return ledger.summary(0).reduce((n, r) => n + r.calls, 0);
        } finally {
          ledger.close();
        }
      },
    };
  }

  function settings() {
    const parsed = parseSettings({});
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.settings;
  }

  test("a long-lived runtime prunes calls older than 62 days when it is built, and stops its timer on close", () => {
    const { vars, calls } = seeded();
    expect(calls()).toBe(2);
    const setInterval_ = spyOn(globalThis, "setInterval");
    const clearInterval_ = spyOn(globalThis, "clearInterval");
    try {
      const runtime = createRuntime(vars, settings(), { longLived: true });
      expect(setInterval_).toHaveBeenCalledTimes(1);
      expect(setInterval_.mock.calls[0]![1]).toBe(86_400_000);
      runtime.close();
      expect(clearInterval_).toHaveBeenCalledTimes(1);
    } finally {
      setInterval_.mockRestore();
      clearInterval_.mockRestore();
    }
    expect(calls()).toBe(1);
  });

  test("the runtime of a single CLI command leaves pruning to the long-lived processes", () => {
    const { vars, calls } = seeded();
    const setInterval_ = spyOn(globalThis, "setInterval");
    try {
      createRuntime(vars, settings()).close();
      expect(setInterval_).not.toHaveBeenCalled();
    } finally {
      setInterval_.mockRestore();
    }
    expect(calls()).toBe(2);
  });
});
