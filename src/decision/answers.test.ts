import { describe, expect, test } from "bun:test";
import { normalizeAnswers } from "./answers.ts";
import type { Question } from "./questions.ts";

const QUESTIONS: Record<string, Question> = {
  yes: { type: "noul", instructions: "q" },
  pick: { type: "choice", instructions: "q", options: { a: "A", b: "B" } },
  level: { type: "score", instructions: "q", levels: ["0", "1", "2"] },
};

describe("normalizeAnswers", () => {
  test("reads each answer type, with or without its type field", () => {
    const n = normalizeAnswers(QUESTIONS, {
      answers: {
        yes: { type: "noul", noul: 0.42, confidence: 0.58 },
        pick: { choice: "b", confidence: 0.9, probabilities: { a: 0.1, b: 0.9 } },
        level: { type: "score", score: 1.5, legend: {} },
      },
    });
    expect(n).toEqual({
      answers: {
        yes: { type: "noul", p: 0.42 },
        pick: { type: "choice", choice: "b", confidence: 0.9 },
        level: { type: "score", score: 1.5 },
      },
      refused: 0,
    });
  });

  test("a refusal, a missing answer and a malformed one are all no answer; only refusals are counted", () => {
    const n = normalizeAnswers(QUESTIONS, {
      answers: { yes: { type: "refusal" }, pick: { type: "choice", choice: "unlisted" } },
    });
    expect(n).toEqual({ answers: { yes: null, pick: null, level: null }, refused: 1 });
  });

  test("out-of-range values and mismatched types are malformed, never clamped", () => {
    const n = normalizeAnswers(QUESTIONS, {
      answers: {
        yes: { type: "noul", noul: 1.2 },
        pick: { type: "noul", noul: 0.5 },
        level: { type: "score", score: 3 },
      },
    });
    expect(n?.answers).toEqual({ yes: null, pick: null, level: null });
    expect(normalizeAnswers(QUESTIONS, { answers: { yes: { noul: -0.01 } } })?.answers.yes).toBeNull();
    expect(normalizeAnswers(QUESTIONS, { answers: { yes: { noul: "0.5" } } })?.answers.yes).toBeNull();
    expect(normalizeAnswers(QUESTIONS, { answers: { yes: [0.5] } })?.answers.yes).toBeNull();
  });

  test("a reply without an answers object is null", () => {
    expect(normalizeAnswers(QUESTIONS, {})).toBeNull();
    expect(normalizeAnswers(QUESTIONS, { answers: [] })).toBeNull();
    expect(normalizeAnswers(QUESTIONS, "text")).toBeNull();
  });
});
