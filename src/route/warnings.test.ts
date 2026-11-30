import { describe, expect, test } from "bun:test";
import type { Hit } from "../outcome.ts";
import { classification, REQUEST } from "./fakes.ts";
import { warningsFor, type WarningInput } from "./warnings.ts";

const NOW = Date.parse("2026-11-17T12:00:00Z");
const hit = (backend: string, over: Partial<Hit> = {}): Hit => ({ title: "t", url: `https://${backend}.com/x`, snippet: "s", date: null, backend, ...over });

function input(over: Partial<WarningInput> = {}): WarningInput {
  return {
    request: REQUEST,
    classification: classification(),
    hits: [hit("a")],
    winner: "a",
    attempts: [{ backend: "a", outcome: { type: "hits", hits: [hit("a")] } }],
    planOrder: ["a", "b"],
    skipped: [],
    familyOf: (id) => id,
    now: NOW,
    ...over,
  };
}

describe("snippet_only", () => {
  test("is always present", () => {
    expect(warningsFor(input())).toEqual(["snippet_only"]);
  });
});

describe("single_index", () => {
  const verify = { ...REQUEST, need: "verify" as const };
  const returned = (...backends: string[]) => backends.map((b) => ({ backend: b, outcome: { type: "hits" as const, hits: [hit(b)] } }));
  test("verify with hits from one family only", () => {
    expect(warningsFor(input({ request: verify, hits: [hit("a"), hit("a2")], attempts: returned("a", "a2"), familyOf: () => "f" }))).toContain("single_index");
  });
  test("it looks at what the backends returned, not at what survived the cut", () => {
    const cutToOne = input({ request: verify, hits: [hit("a")], attempts: returned("a", "b") });
    expect(warningsFor(cutToOne)).not.toContain("single_index");
    const oneAnswered = input({ request: verify, hits: [hit("a")], attempts: [...returned("a"), { backend: "b", outcome: { type: "empty" as const } }] });
    expect(warningsFor(oneAnswered)).toContain("single_index");
  });
  test("not with two families, not for quick, not without hits", () => {
    expect(warningsFor(input({ request: verify, hits: [hit("a"), hit("b")], attempts: returned("a", "b") }))).not.toContain("single_index");
    expect(warningsFor(input({ hits: [hit("a")] }))).not.toContain("single_index");
    expect(warningsFor(input({ request: verify, hits: [], attempts: [] }))).not.toContain("single_index");
  });
});

describe("recency", () => {
  const recent = classification({ recencyDays: 7 });
  test("no_dates when recency mattered and nothing is dated", () => {
    expect(warningsFor(input({ classification: recent }))).toContain("no_dates");
  });
  test("not when recency did not matter", () => {
    expect(warningsFor(input())).not.toContain("no_dates");
  });
  test("stale when the newest date is older than the window", () => {
    const hits = [hit("a", { date: "2026-10-01" }), hit("a", { date: "2026-10-20", url: "https://a.com/2" })];
    const w = warningsFor(input({ classification: recent, hits }));
    expect(w).toContain("stale");
    expect(w).not.toContain("no_dates");
  });
  test("fresh enough, window edge included", () => {
    expect(warningsFor(input({ classification: recent, hits: [hit("a", { date: "2026-11-10" })] }))).not.toContain("stale");
    expect(warningsFor(input({ classification: recent, hits: [hit("a", { date: "2026-11-09" })] }))).toContain("stale");
  });
});

describe("quota_degraded", () => {
  const winnerB = {
    winner: "b",
    hits: [hit("b")],
    planOrder: ["a", "b"],
  };
  test("a backend ahead of the winner answered quota or throttled", () => {
    for (const type of ["quota", "throttled"] as const) {
      const outcome = type === "quota" ? ({ type, resumeAt: null, detail: "" } as const) : ({ type, retryAfterMs: null, detail: "" } as const);
      const w = warningsFor(input({ ...winnerB, attempts: [{ backend: "a", outcome }, { backend: "b", outcome: { type: "hits", hits: [hit("b")] } }] }));
      expect(w).toContain("quota_degraded");
    }
  });
  test("a plain failure or empty ahead of the winner is not quota", () => {
    const w = warningsFor(
      input({ ...winnerB, attempts: [{ backend: "a", outcome: { type: "failed", transient: true, detail: "" } }, { backend: "b", outcome: { type: "hits", hits: [hit("b")] } }] }),
    );
    expect(w).not.toContain("quota_degraded");
  });
  test("a quota failure behind the winner does not count", () => {
    const w = warningsFor(
      input({ attempts: [{ backend: "a", outcome: { type: "hits", hits: [hit("a")] } }, { backend: "b", outcome: { type: "quota", resumeAt: null, detail: "" } }] }),
    );
    expect(w).not.toContain("quota_degraded");
  });
  test("a quota-related skip ranked ahead of the winner counts", () => {
    const skip = { backend: "x", reason: "cooldown" as const, quotaRelated: true, position: 0 };
    expect(warningsFor(input({ skipped: [skip] }))).toContain("quota_degraded");
  });
  test("a skip ranked behind the winner, or not quota-related, does not", () => {
    expect(warningsFor(input({ skipped: [{ backend: "x", reason: "budget", quotaRelated: true, position: 1 }] }))).not.toContain("quota_degraded");
    expect(warningsFor(input({ skipped: [{ backend: "x", reason: "cooldown", quotaRelated: false, position: 0 }] }))).not.toContain("quota_degraded");
  });
  test("no winner, no degradation claim", () => {
    expect(warningsFor(input({ winner: null, hits: [], skipped: [{ backend: "x", reason: "budget", quotaRelated: true, position: 0 }] }))).toEqual(["snippet_only"]);
  });
});

describe("near_match", () => {
  const named = { ...REQUEST, newName: "Frobnicate" };
  test("the name appears nowhere", () => {
    expect(warningsFor(input({ request: named }))).toContain("near_match");
  });
  test("found case-insensitively in title, snippet or URL", () => {
    expect(warningsFor(input({ request: named, hits: [hit("a", { title: "About FROBNICATE" })] }))).not.toContain("near_match");
    expect(warningsFor(input({ request: named, hits: [hit("a", { snippet: "the frobnicate tool" })] }))).not.toContain("near_match");
    expect(warningsFor(input({ request: named, hits: [hit("a", { url: "https://x.com/frobnicate" })] }))).not.toContain("near_match");
  });
  test("not raised without hits or without a name", () => {
    expect(warningsFor(input({ request: named, hits: [] }))).not.toContain("near_match");
    expect(warningsFor(input())).not.toContain("near_match");
  });
});
