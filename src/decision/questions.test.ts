import { describe, expect, test } from "bun:test";
import type { Hit } from "../outcome.ts";
import { classifyQuestions, gateQuestions, screenQuestions, wireQuestions } from "./questions.ts";

const HIT = (i: number): Hit => ({
  title: `Result ${i}`,
  url: `https://example.test/${i}`,
  snippet: `Snippet ${i}`,
  date: null,
  backend: "a",
});

describe("classifyQuestions", () => {
  test("asks kind, recency, exact and zh_sources about the dated query", () => {
    const set = classifyQuestions("bun sqlite wal", new Date("2026-11-24T10:00:00Z"));
    expect(set.context).toBe("Date: 2026-11-24\nQuery: bun sqlite wal");
    expect(Object.keys(set.questions)).toEqual(["kind", "recency", "exact", "zh_sources"]);
  });

  test("unanswered questions read as their neutral defaults", () => {
    const set = classifyQuestions("q", new Date("2026-11-24T00:00:00Z"));
    expect(set.read({ kind: null, recency: null, exact: null, zh_sources: null })).toEqual({
      kind: "other",
      kindConfidence: 0,
      exact: 0,
      recencyScore: 0,
      chinese: 0,
    });
    expect(
      set.read({
        kind: { type: "choice", choice: "paper", confidence: null },
        recency: { type: "score", score: 2.5 },
        exact: { type: "noul", p: 0.8 },
        zh_sources: { type: "noul", p: 0.1 },
      }),
    ).toEqual({ kind: "paper", kindConfidence: 0, exact: 0.8, recencyScore: 2.5, chinese: 0.1 });
  });
});

describe("gateQuestions", () => {
  test("asks i<n> only for suspicious hits in range, and aligns injection to hit indexes", () => {
    const set = gateQuestions("q", [HIT(0), HIT(1), HIT(2)], null, [2, 0, 2, 7, -1]);
    expect(Object.keys(set.questions).filter((k) => k.startsWith("i"))).toEqual(["i2", "i0"]);
    const injectionQuestion = set.questions.i2!;
    expect(injectionQuestion.type === "noul" && injectionQuestion.criteria !== undefined).toBe(true);
    const verdict = set.read({
      answerable: { type: "noul", p: 0.9 },
      r0: { type: "noul", p: 0.5 },
      i0: { type: "noul", p: 0.95 },
      i2: null,
    });
    expect(verdict?.injection).toEqual([0.95, null, null]);
    expect(verdict?.relevance).toEqual([0.5, null, null]);
  });

  test("no suspicious hits: no i<n> question and no injection field", () => {
    const set = gateQuestions("q", [HIT(0)], "Name");
    expect(Object.keys(set.questions)).toEqual(["answerable", "conflict", "r0", "same_name"]);
    const verdict = set.read({ answerable: { type: "noul", p: 0.7 }, same_name: { type: "noul", p: 0.2 } });
    expect(verdict).toEqual({ relevance: [null], answerable: 0.7, conflict: 0, sameName: 0.2 });
  });

  test("an unanswered answerable means no verdict", () => {
    const set = gateQuestions("q", [HIT(0)], null);
    expect(set.read({ answerable: null, r0: { type: "noul", p: 0.9 } })).toBeNull();
  });

  test("asks about at most 20 hits, snippets cut to 260 characters", () => {
    const hits = Array.from({ length: 25 }, (_, i) => ({ ...HIT(i), snippet: "x".repeat(400) }));
    const set = gateQuestions("q", hits, null, [22]);
    expect(Object.keys(set.questions).filter((k) => /^r\d+$/.test(k))).toHaveLength(20);
    expect(set.questions.i22).toBeUndefined();
    expect(set.context).toContain(`| ${"x".repeat(260)}\n`);
    expect(set.context).not.toContain("x".repeat(261));
  });
});

describe("screenQuestions", () => {
  test("one question per text window, verdicts in window order", () => {
    const set = screenQuestions(["first  window", "second"]);
    expect(Object.keys(set.questions)).toEqual(["s0", "s1"]);
    expect(set.context).toBe("Text windows from one web page:\n[0] first window\n[1] second");
    expect(set.read({ s0: null, s1: { type: "noul", p: 0.91 } })).toEqual({ verdicts: [null, 0.91] });
  });
});

describe("wireQuestions", () => {
  test("noul criteria take the format's key names; choice and score criteria are the options and levels", () => {
    const wire = wireQuestions(
      {
        a: { type: "noul", instructions: "A?", criteria: { yes: "Y", no: "N" } },
        b: { type: "noul", instructions: "B?" },
        c: { type: "choice", instructions: "C?", options: { x: "X" } },
        d: { type: "score", instructions: "D?", levels: ["low", "high"] },
      },
      (yes, no) => ({ true: yes, false: no }),
    );
    expect(wire).toEqual({
      a: { type: "noul", instructions: "A?", criteria: { true: "Y", false: "N" } },
      b: { type: "noul", instructions: "B?" },
      c: { type: "choice", instructions: "C?", criteria: { x: "X" } },
      d: { type: "score", instructions: "D?", criteria: ["low", "high"] },
    });
  });
});
