import { nextUtcMidnight, nextUtcMonth } from "../ledger/budget.ts";
import type { CallRow, Cooldown, Ledger, LedgerSnapshot } from "../ledger/store.ts";
import { MAX_COOLDOWN_MS, type Metered, type Outcome } from "../outcome.ts";

/** Cooldown for the 1st, 2nd, 3rd and later throttle in a row without Retry-After (SPEC "Execution"). */
export const THROTTLE_LADDER_MS: readonly number[] = [60_000, 5 * 60_000, 30 * 60_000, 6 * 3_600_000];
export const THROTTLE_DEFAULT_MS = THROTTLE_LADDER_MS[0]!;
export const UNKNOWN_QUOTA_MS = 6 * 3_600_000;
export const TRANSIENT_FAILURE_MS = 5 * 60_000;
export const PERMANENT_FAILURE_MS = 3_600_000;
export const TRANSIENT_STREAK = 3;
/** This many `rejected` in a row from one backend count as one not-transient failure (SPEC "Types"). */
export const REJECTED_STREAK = 5;

/**
 * Cooldown an outcome causes, per SPEC "Execution". `streak` counts the calls of this backend that ended
 * like `outcome`, including the one just recorded: consecutive transient failures, the current throttle
 * run for `throttled`, consecutive rejections for `rejected`. Reasons are the outcome type, with
 * `failed-permanent` for a failure that is not transient; `plan` reads `quota` and `throttled`. A single
 * `rejected` sets nothing: it is about one request; five in a row mean the interface changed.
 */
export function cooldownFor(outcome: Outcome, backend: Metered, now: number, streak: number): Cooldown | null {
  switch (outcome.type) {
    case "hits":
    case "empty":
      return null;
    case "rejected":
      return streak >= REJECTED_STREAK ? { backend: backend.id, untilTs: now + PERMANENT_FAILURE_MS, reason: "failed-permanent" } : null;
    case "quota":
      return { backend: backend.id, untilTs: quotaEnd(outcome.resumeAt, backend, now), reason: "quota" };
    case "throttled": {
      const retry = outcome.retryAfterMs;
      const wait = retry !== null && retry >= 0 ? Math.min(retry, MAX_COOLDOWN_MS) : throttleLadderMs(streak);
      return { backend: backend.id, untilTs: now + wait, reason: "throttled" };
    }
    case "failed":
      if (!outcome.transient) return { backend: backend.id, untilTs: now + PERMANENT_FAILURE_MS, reason: "failed-permanent" };
      return streak >= TRANSIENT_STREAK ? { backend: backend.id, untilTs: now + TRANSIENT_FAILURE_MS, reason: "failed" } : null;
  }
}

function quotaEnd(resumeAt: number | null, backend: Metered, now: number): number {
  if (resumeAt !== null && resumeAt > now) return Math.min(resumeAt, now + MAX_COOLDOWN_MS);
  switch (backend.budget.type) {
    case "daily":
      return nextUtcMidnight(now);
    case "monthly":
      return nextUtcMonth(now);
    case "unmetered":
    case "unknown":
    case "paid":
      return now + UNKNOWN_QUOTA_MS;
  }
}

function throttleLadderMs(streak: number): number {
  return THROTTLE_LADDER_MS[Math.min(Math.max(streak, 1), THROTTLE_LADDER_MS.length) - 1]!;
}

function streakOf(ledger: Ledger, id: string, outcome: Outcome, now: number): number {
  switch (outcome.type) {
    case "failed":
      return outcome.transient ? ledger.consecutiveTransientFailures(id) : 0;
    case "throttled":
      return ledger.throttleRun(id, now);
    case "rejected":
      return ledger.consecutiveRejections(id);
    default:
      return 0;
  }
}

/**
 * Write one finished call and the cooldown it causes. Keep the failure kind even for probes that suppress
 * cooldowns. A ledger that cannot be written is logged to stderr and never costs the caller a result
 * (SPEC "Execution"): each write is tried on its own.
 */
export function settleCall(
  ledger: Ledger,
  subject: Metered,
  call: CallRow,
  outcome: Outcome | null,
  { applyCooldown = true }: { applyCooldown?: boolean } = {},
): void {
  try {
    ledger.record(outcome?.type === "failed" ? { ...call, transient: outcome.transient } : call);
  } catch (error) {
    console.error(`ledger: could not record a ${subject.id} call: ${String(error).slice(0, 160)}`);
  }
  if (outcome === null || !applyCooldown) return;
  try {
    const streak = streakOf(ledger, subject.id, outcome, call.ts);
    const cooldown = cooldownFor(outcome, subject, call.ts, streak);
    if (cooldown !== null) ledger.setCooldown(cooldown);
  } catch (error) {
    console.error(`ledger: could not set a ${subject.id} cooldown: ${String(error).slice(0, 160)}`);
  }
}

/**
 * What the ledger knows about each backend, for `plan`. A ledger that cannot be read gives an empty snapshot and one
 * line on stderr, and the search goes on in registry order: accounting never costs the caller a result (SPEC "Execution").
 */
export function snapshotOrEmpty(ledger: Ledger, backends: readonly Metered[], now: number): LedgerSnapshot {
  try {
    return ledger.snapshot(backends, now);
  } catch (error) {
    console.error(`ledger: could not read state, searching without it: ${String(error).slice(0, 160)}`);
    return {};
  }
}
