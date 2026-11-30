import type { AttemptOutcome } from "./execute.ts";
import type { SkippedBackend } from "./plan.ts";
import type { ScreenFlags } from "./screen.ts";
import type { BackendId, Classification, Hit, SearchRequest, Warning } from "../outcome.ts";

const DAY_MS = 86_400_000;

export interface DecisionWarningFlags {
  conflict: boolean;
  lowRelevance: boolean;
  sameNameMismatch: boolean;
}

export interface WarningInput {
  request: SearchRequest;
  classification: Classification;
  /** The merged hits the caller gets. */
  hits: readonly Hit[];
  winner: BackendId | null;
  attempts: readonly { backend: BackendId; outcome: AttemptOutcome }[];
  /** Backend ids in plan order. */
  planOrder: readonly BackendId[];
  skipped: readonly SkippedBackend[];
  familyOf: (backend: BackendId) => string;
  now: number;
  decisionFlags?: DecisionWarningFlags;
  /** What screening the hits did (SPEC "Untrusted text"); absent means nothing was screened. */
  screen?: ScreenFlags;
}

/** SPEC "Response": which warnings apply. `snippet_only` is always present on search results. */
export function warningsFor(input: WarningInput): Warning[] {
  const { request, classification, hits, now } = input;
  const out: Warning[] = [];

  if (request.need === "verify") {
    // What the backends returned, not what survived merging and the cut to `maxResults`.
    const families = new Set(input.attempts.filter((a) => a.outcome.type === "hits").map((a) => input.familyOf(a.backend)));
    if (families.size === 1) out.push("single_index");
  }

  const recency = classification.recencyDays;
  if (recency !== null && hits.length > 0) {
    const dates = hits.map((h) => h.date).filter((d): d is string => d !== null);
    if (dates.length === 0) {
      out.push("no_dates");
    } else {
      const newest = dates.reduce((a, b) => (a > b ? a : b));
      const cutoff = new Date(now - recency * DAY_MS).toISOString().slice(0, 10);
      if (newest < cutoff) out.push("stale");
    }
  }

  if (quotaDegraded(input)) out.push("quota_degraded");

  if (request.newName !== null && hits.length > 0) {
    const needle = request.newName.toLowerCase();
    const found = hits.some((h) => `${h.title}\n${h.snippet}\n${h.url}`.toLowerCase().includes(needle));
    if (!found || input.decisionFlags?.sameNameMismatch === true) out.push("near_match");
  }

  if (input.decisionFlags?.conflict === true && hits.length > 0) out.push("conflict");
  if (input.decisionFlags?.lowRelevance === true && hits.length > 0) out.push("low_relevance");
  if (input.screen?.filteredSpam === true) out.push("filtered_spam");
  if (input.screen?.injectionSanitized === true) out.push("injection_sanitized");

  out.push("snippet_only");
  return out;
}

/** A backend ranked ahead of the winner was skipped or failed because of quota or throttling. */
function quotaDegraded(input: WarningInput): boolean {
  if (input.winner === null) return false;
  const winnerIndex = input.planOrder.indexOf(input.winner);
  if (winnerIndex < 0) return false;
  const failedAhead = input.attempts.some((a) => {
    const index = input.planOrder.indexOf(a.backend);
    return index >= 0 && index < winnerIndex && (a.outcome.type === "quota" || a.outcome.type === "throttled");
  });
  if (failedAhead) return true;
  return input.skipped.some((s) => s.quotaRelated && s.position <= winnerIndex);
}
