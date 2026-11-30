// Reads the `answers` object both request formats return ({name: {type, noul | choice | score, ...}}) into checked
// answers, once, at the boundary (SPEC "Decision API": a refusal, a missing and a malformed answer are all "no answer").
import type { Answer, Answers, Question } from "./questions.ts";

export interface NormalizedAnswers {
  answers: Answers;
  /** Questions the provider declined with `{type: "refusal"}`. All of them refused means the text was blocked. */
  refused: number;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function finite(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function probability(v: unknown): number | null {
  const n = finite(v);
  return n !== null && n >= 0 && n <= 1 ? n : null;
}

function normalizeOne(question: Question, raw: Record<string, unknown>): Answer | null {
  // Some replies omit `type`; one that names another type than the question's is malformed.
  if (raw.type !== undefined && raw.type !== question.type) return null;
  switch (question.type) {
    case "noul": {
      const p = probability(raw.noul);
      return p === null ? null : { type: "noul", p };
    }
    case "choice": {
      const choice = raw.choice;
      if (typeof choice !== "string" || !Object.hasOwn(question.options, choice)) return null;
      return { type: "choice", choice, confidence: probability(raw.confidence) };
    }
    case "score": {
      const score = finite(raw.score);
      return score !== null && score >= 0 && score <= question.levels.length - 1 ? { type: "score", score } : null;
    }
  }
}

/** Null when the reply has no `answers` object at all. */
export function normalizeAnswers(questions: Readonly<Record<string, Question>>, value: unknown): NormalizedAnswers | null {
  const raw = asRecord(asRecord(value)?.answers);
  if (raw === null) return null;
  const answers: Record<string, Answer | null> = {};
  let refused = 0;
  for (const [name, question] of Object.entries(questions)) {
    const entry = asRecord(raw[name]);
    if (entry?.type === "refusal") {
      refused++;
      answers[name] = null;
      continue;
    }
    answers[name] = entry === null ? null : normalizeOne(question, entry);
  }
  return { answers, refused };
}
