// The System One request format (`state`), shared by TypeSafe Jev and OpenRouter, and the Jev provider.
// Docs: https://docs.typesafe.ai/api, https://docs.typesafe.ai/api/errors, https://docs.typesafe.ai/models (read 2026-11-29).
import { classifyHttp } from "../backends/mcp.ts";
import type { DecisionProvider } from "./provider.ts";
import { wireQuestions, type QuestionSet } from "./questions.ts";

export function systemOneRequest(model: string, set: QuestionSet<unknown>, key: string): { headers: Record<string, string>; body: unknown } {
  return {
    headers: { authorization: `Bearer ${key}` },
    body: { model, state: set.context, questions: wireQuestions(set.questions, (yes, no) => ({ true: yes, false: no })) },
  };
}

export const JEV: DecisionProvider = {
  id: "jev",
  ledgerId: "jev-decision",
  keyName: "JEV_API_KEY",
  budget: { type: "unknown" },
  endpoint: "https://api.typesafe.ai/v1/systemone",
  // Pinned: the shared thresholds were checked against this version, and `jev-latest` moves.
  models: ["jev-1.14.0"],
  request: systemOneRequest,
  // The generic HTTP rules already say what Jev means: 402 (prepaid credits used up) is `quota`, 529 (overloaded) a
  // transient `failed`, 429 `throttled` for its `retry-after`. The error bodies are not published.
  failure: (reply) => classifyHttp(reply),
};
