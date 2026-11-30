import { describe, expect, test } from "bun:test";
import { allBackends } from "../backends/registry.ts";
import { DECISION_PROVIDERS } from "../decision/router.ts";
import { createKeyStore } from "../keys/store.ts";
import { defaultReaders } from "../read/read.ts";
import { fake } from "../route/fakes.ts";
import { decisionRows, doctorRows, ledgerReport } from "./report.ts";
import { Ledger } from "./store.ts";

const NOW = Date.parse("2026-11-17T12:00:00Z");

describe("doctorRows", () => {
  test("enabled, cooldown, budget left and latency per backend", () => {
    const ledger = new Ledger(":memory:");
    const you = fake({ id: "you", budget: { type: "daily", limit: 100 } });
    const par = fake({ id: "parallel", budget: { type: "unknown" }, enabled: false });
    ledger.record({ ts: NOW - 1000, backend: "you", outcome: "hits", latencyMs: 900, cost: 1, queryHash: "h" });
    ledger.record({ ts: NOW - 900, backend: "you", outcome: "hits", latencyMs: 1100, cost: 1, queryHash: "h" });
    ledger.setCooldown({ backend: "parallel", untilTs: NOW + 5000, reason: "throttled" });
    const keys = createKeyStore({ env: () => undefined, home: "/nonexistent/search-router-test" });
    expect(doctorRows([you, par], ledger, keys, NOW)).toEqual([
      {
        backend: "you",
        enabled: true,
        key: null,
        cooldown: null,
        budget: { type: "daily", limit: 100, usdPerCall: null, spentInWindow: 2, left: 98 },
        recentLatencyMs: 1000,
      },
      {
        backend: "parallel",
        enabled: false,
        key: { name: "PARALLEL_API_KEY", source: "unset", length: 0 },
        cooldown: { reason: "throttled", untilTs: NOW + 5000 },
        budget: { type: "unknown", limit: null, usdPerCall: null, spentInWindow: 0, left: null },
        recentLatencyMs: null,
      },
    ]);
  });
});

test("a backend that needs a key shows where it comes from, never the value", () => {
  const ledger = new Ledger(":memory:");
  const tavily = fake({ id: "tavily", enabled: true });
  const exa = fake({ id: "exa", enabled: false });
  const keys = createKeyStore({ env: (name) => (name === "TAVILY_API_KEY" ? "test-key-000" : undefined), home: "/nonexistent/search-router-test" });
  const rows = doctorRows([tavily, exa], ledger, keys, NOW);
  expect(rows.map((r) => r.key)).toEqual([
    { name: "TAVILY_API_KEY", source: "env", length: 12 },
    { name: "EXA_API_KEY", source: "unset", length: 0 },
  ]);
  expect(JSON.stringify(rows)).not.toContain("test-key-000");
});

test("a paid backend shows its price per call and no limit", () => {
  const ledger = new Ledger(":memory:");
  const deepseek = fake({ id: "deepseek", budget: { type: "paid", usdPerCall: 0.00075 }, cost: 0.00075 });
  const keys = createKeyStore({ env: (name) => (name === "DEEPSEEK_API_KEY" ? "test-key-000" : undefined), home: "/nonexistent/search-router-test" });
  expect(doctorRows([deepseek], ledger, keys, NOW)[0]).toMatchObject({
    key: { name: "DEEPSEEK_API_KEY", source: "env" },
    budget: { type: "paid", limit: null, usdPerCall: 0.00075, spentInWindow: 0, left: null },
  });
});

describe("ledgerReport", () => {
  test("today only or all time, plus live cooldowns", () => {
    const ledger = new Ledger(":memory:");
    ledger.record({ ts: NOW - 86_400_000, backend: "a", outcome: "hits", latencyMs: 1, cost: 1, queryHash: "h" });
    ledger.record({ ts: NOW, backend: "a", outcome: "empty", latencyMs: 1, cost: 1, queryHash: "h" });
    ledger.setCooldown({ backend: "a", untilTs: NOW + 1, reason: "quota" });
    expect(ledgerReport(ledger, NOW, true).calls).toEqual([{ backend: "a", outcome: "empty", calls: 1, cost: 1 }]);
    expect(ledgerReport(ledger, NOW, false).calls).toHaveLength(2);
    expect(ledgerReport(ledger, NOW, true).cooldowns).toEqual([{ backend: "a", untilTs: NOW + 1, reason: "quota" }]);
  });
});

test("every backend and reader takes its key from the catalog: set, missing, or not needed", () => {
  const ledger = new Ledger(":memory:");
  const keys = createKeyStore({
    env: (name) => (name === "GITHUB_TOKEN" || name === "QIANFAN_API_KEY" ? "test-key-000" : undefined),
    home: "/nonexistent/search-router-test",
  });
  const rows = doctorRows([...allBackends(keys), ...defaultReaders(keys)], ledger, keys, NOW);
  const byId = Object.fromEntries(rows.map((r) => [r.backend, r]));
  expect(byId.github).toMatchObject({ enabled: true, key: { name: "GITHUB_TOKEN", source: "env", length: 12 } });
  expect(byId["github-issues"]!.key).toEqual({ name: "GITHUB_TOKEN", source: "env", length: 12 });
  expect(byId.baidu).toMatchObject({ enabled: true, key: { name: "QIANFAN_API_KEY", source: "env" } });
  expect(byId.bocha).toMatchObject({ enabled: false, key: { name: "BOCHA_API_KEY", source: "unset", length: 0 } });
  expect(byId.stackexchange!.key).toEqual({ name: "STACKEXCHANGE_KEY", source: "unset", length: 0 });
  expect(byId.context7!.key?.name).toBe("CONTEXT7_API_KEY");
  expect(byId.openalex!.key?.name).toBe("OPENALEX_API_KEY");
  expect(byId["semantic-scholar"]!.key?.name).toBe("SEMANTIC_SCHOLAR_API_KEY");
  expect(byId.jina).toMatchObject({ enabled: true, key: { name: "JINA_API_KEY", source: "unset" } });
  expect(byId["parallel-fetch"]!.key?.name).toBe("PARALLEL_API_KEY");
  expect(byId["tinyfish-fetch"]).toMatchObject({ enabled: false, key: { name: "TINYFISH_API_KEY" } });
  for (const keyless of ["you", "tavily-keyless", "hn", "arxiv", "pkg-go"]) expect(byId[keyless]!.key).toBeNull();
  expect(JSON.stringify(rows)).not.toContain("test-key-000");
});

describe("decisionRows", () => {
  test("one row per provider: key source, calls today, the newest outcome, cooldown and allowance", () => {
    const ledger = new Ledger(":memory:");
    const call = (ts: number, backend: string, outcome: "hits" | "throttled" | "blocked" | "busy") =>
      ledger.record({ ts, backend, outcome, latencyMs: 300, cost: 1, queryHash: "h" });
    call(NOW - 86_400_000, "gemini-decision", "hits");
    call(NOW - 3000, "gemini-decision", "blocked");
    call(NOW - 2000, "gemini-decision", "hits");
    call(NOW - 1000, "gemini-decision", "throttled");
    ledger.setCooldown({ backend: "gemini-decision", untilTs: NOW + 60_000, reason: "throttled" });
    call(NOW - 500, "openrouter-decision", "busy");
    const keys = createKeyStore({ env: (name) => (name === "GEMINI_API_KEY" ? "test-key-000" : undefined), home: "/nonexistent/search-router-test" });

    const rows = decisionRows(DECISION_PROVIDERS, ledger, keys, NOW);
    expect(rows).toEqual([
      {
        provider: "gemini",
        ledgerId: "gemini-decision",
        key: { name: "GEMINI_API_KEY", source: "env", length: 12 },
        callsToday: 3,
        last: { outcome: "throttled", ts: NOW - 1000 },
        cooldown: { reason: "throttled", untilTs: NOW + 60_000 },
        budget: { type: "daily", limit: 10_000, spentInWindow: 3, left: 9997 },
      },
      {
        provider: "jev",
        ledgerId: "jev-decision",
        key: { name: "JEV_API_KEY", source: "unset", length: 0 },
        callsToday: 0,
        last: null,
        cooldown: null,
        budget: { type: "unknown", limit: null, spentInWindow: 0, left: null },
      },
      {
        provider: "openrouter",
        ledgerId: "openrouter-decision",
        key: { name: "OPENROUTER_API_KEY", source: "unset", length: 0 },
        callsToday: 1,
        last: { outcome: "busy", ts: NOW - 500 },
        cooldown: null,
        budget: { type: "unknown", limit: null, spentInWindow: 0, left: null },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain("test-key-000");
  });
});

test("the ledger report counts every outcome of a decision provider, blocked and busy included", () => {
  const ledger = new Ledger(":memory:");
  for (const outcome of ["hits", "hits", "blocked", "busy", "busy", "throttled", "aborted"] as const) {
    ledger.record({ ts: NOW, backend: "openrouter-decision", outcome, latencyMs: 1, cost: 1, queryHash: "h" });
  }
  expect(ledgerReport(ledger, NOW, true).calls).toEqual([
    { backend: "openrouter-decision", outcome: "aborted", calls: 1, cost: 1 },
    { backend: "openrouter-decision", outcome: "blocked", calls: 1, cost: 1 },
    { backend: "openrouter-decision", outcome: "busy", calls: 2, cost: 2 },
    { backend: "openrouter-decision", outcome: "hits", calls: 2, cost: 2 },
    { backend: "openrouter-decision", outcome: "throttled", calls: 1, cost: 1 },
  ]);
});
