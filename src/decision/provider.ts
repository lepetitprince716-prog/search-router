// What one decision provider is to the router (SPEC "Decision API", "Providers"): where it is, how it is paid for,
// how a question set becomes its request, and how its error replies map onto outcomes.
import type { KeyName } from "../keys/names.ts";
import type { Budget, Failure } from "../outcome.ts";
import type { QuestionSet } from "./questions.ts";
import type { HttpReply } from "./transport.ts";

export const DECISION_PROVIDER_IDS = ["gemini", "jev", "openrouter"] as const;
export type DecisionProviderId = (typeof DECISION_PROVIDER_IDS)[number];

export function isDecisionProviderId(text: string): text is DecisionProviderId {
  return (DECISION_PROVIDER_IDS as readonly string[]).includes(text);
}

/**
 * How a provider's error reply ends an attempt, besides the shared `Failure` outcomes: `blocked` is a refusal of this
 * text for its content (next provider, no cooldown); `next-model` is a shared upstream pool that is full (next model of
 * the same provider, no cooldown).
 */
export type ProviderFailure = Failure | { type: "blocked"; detail: string } | { type: "next-model"; detail: string };

export interface DecisionProvider {
  id: DecisionProviderId;
  /** The row name in the ledger: calls, cooldowns and allowance are kept under it. */
  ledgerId: string;
  keyName: KeyName;
  budget: Budget;
  endpoint: string;
  /** Tried in order within one attempt at this provider. */
  models: readonly string[];
  request(model: string, set: QuestionSet<unknown>, key: string): { headers: Record<string, string>; body: unknown };
  failure(reply: HttpReply, now: number): ProviderFailure;
}
