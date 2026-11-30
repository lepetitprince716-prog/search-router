import type { DecisionProvider, DecisionProviderId } from "../decision/provider.ts";
import { entryCovering } from "../keys/catalog.ts";
import type { KeyStatus } from "../keys/names.ts";
import type { KeyStore } from "../keys/store.ts";
import type { BackendId, Metered } from "../outcome.ts";
import { limitOf, remaining, startOfUtcDay } from "./budget.ts";
import type { CallOutcome, Ledger } from "./store.ts";

export interface DoctorRow {
  backend: BackendId;
  enabled: boolean;
  /** Where the key comes from, for a backend that takes one (catalog `covers`); null when none is needed. Never the value. */
  key: KeyStatus | null;
  cooldown: { reason: string; untilTs: number } | null;
  budget: { type: string; limit: number | null; usdPerCall: number | null; spentInWindow: number; left: number | null };
  recentLatencyMs: number | null;
}

/** A search backend or a page reader; a reader without `enabled` is always enabled. */
export type DoctorSubject = Metered & { enabled?(): boolean };

/** One row per backend or reader: enabled, key source, cooldown, budget left and recent latency. */
export function doctorRows(subjects: readonly DoctorSubject[], ledger: Ledger, keys: KeyStore, now: number): DoctorRow[] {
  return subjects.map((backend) => {
    const state = ledger.stateOf(backend, now);
    const entry = entryCovering(backend.id);
    return {
      backend: backend.id,
      enabled: backend.enabled?.() ?? true,
      key: entry === undefined ? null : keys.status(entry.key),
      cooldown: state.cooldown === null ? null : { reason: state.cooldown.reason, untilTs: state.cooldown.untilTs },
      budget: {
        type: backend.budget.type,
        limit: limitOf(backend.budget),
        usdPerCall: backend.budget.type === "paid" ? backend.budget.usdPerCall : null,
        spentInWindow: state.spentInWindow,
        left: remaining(backend.budget, state.spentInWindow),
      },
      recentLatencyMs: state.medianLatencyMs,
    };
  });
}

export interface DecisionRow {
  provider: DecisionProviderId;
  ledgerId: string;
  key: KeyStatus;
  callsToday: number;
  last: { outcome: CallOutcome; ts: number } | null;
  cooldown: { reason: string; untilTs: number } | null;
  budget: { type: string; limit: number | null; spentInWindow: number; left: number | null };
}

/** One row per decision provider: key source, calls since 00:00 UTC, the newest call's outcome, cooldown and allowance. */
export function decisionRows(providers: readonly DecisionProvider[], ledger: Ledger, keys: KeyStore, now: number): DecisionRow[] {
  return providers.map((provider) => {
    const subject: Metered = { id: provider.ledgerId, budget: provider.budget };
    const state = ledger.stateOf(subject, now);
    return {
      provider: provider.id,
      ledgerId: provider.ledgerId,
      key: keys.status(provider.keyName),
      callsToday: ledger.callsSince(provider.ledgerId, startOfUtcDay(now)),
      last: ledger.lastCall(provider.ledgerId),
      cooldown: state.cooldown === null ? null : { reason: state.cooldown.reason, untilTs: state.cooldown.untilTs },
      budget: { type: provider.budget.type, limit: limitOf(provider.budget), spentInWindow: state.spentInWindow, left: remaining(provider.budget, state.spentInWindow) },
    };
  });
}

export interface LedgerReport {
  since: number | null;
  calls: { backend: BackendId; outcome: string; calls: number; cost: number }[];
  cooldowns: { backend: BackendId; reason: string; untilTs: number }[];
}

export function ledgerReport(ledger: Ledger, now: number, todayOnly: boolean): LedgerReport {
  const since = todayOnly ? startOfUtcDay(now) : null;
  return {
    since,
    calls: ledger.summary(since ?? 0),
    cooldowns: ledger.cooldowns(now),
  };
}
