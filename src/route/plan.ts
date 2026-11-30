import { lowOnBudget, pacedOut, remaining, shareLeft } from "../ledger/budget.ts";
import { NO_STATE, type BackendState, type LedgerSnapshot } from "../ledger/store.ts";
import type { Backend, BackendId, Budget, Classification, SearchRequest, SkipReason } from "../outcome.ts";

export interface SkippedBackend {
  backend: BackendId;
  reason: SkipReason;
  /** Skipped because an allowance was used up or a rate limit is running. */
  quotaRelated: boolean;
  /** The backend ranks before `order[position]` (so before the whole order when 0). */
  position: number;
}

export interface Plan {
  order: Backend[];
  skipped: SkippedBackend[];
}

export { NO_STATE };

const BUDGET_RANK: Record<Budget["type"], number> = { unmetered: 0, daily: 1, unknown: 2, monthly: 3, paid: 4 };

/** Cooldown reasons that mean "out of allowance or rate limited" (see route/cooldown.ts). */
const QUOTA_REASONS: ReadonlySet<string> = new Set(["quota", "throttled"]);

/** What the order reads about anything that can be tried, a search backend or a page reader. */
export interface Ranked {
  budget: Budget;
  state: BackendState;
  /** `Backend.quality`; `null` for a specialist and for a page reader. */
  quality: number | null;
  specialist: boolean;
  /** Holding back allowance (`holdingBack`) and able to run: it goes behind the others. */
  saving: boolean;
  /** Registry order, the last tie-breaker. */
  index: number;
}

interface Candidate extends Ranked {
  backend: Backend;
  semanticOnly: boolean;
  /** Reason this backend cannot be used right now, if any. */
  excluded: Exclude<SkipReason, "unfit"> | null;
}

/**
 * Pure ordering. Excluded: disabled, in cooldown, metered budget used up, or not fit for the kind.
 * Order: free backends first, then `paid` ones, whatever their specialties. Within each: specialists for the
 * kind, then general backends. Within a group: backends with allowance to spare before those that are saving
 * it (a monthly one that spent today's share, a metered one under 20% left); then the lower recent latency,
 * a backend without samples counting as `UNMEASURED_LATENCY_MS`; then quality, higher first, `null` last; then
 * budget type (unmetered, daily, unknown, monthly); then share of budget left. With `allowPaid` false a `paid` backend is left out and listed as
 * `disabled`. A backend whose `enabled`, `budget` or `costOf` throws is listed as `disabled` too: planning never throws for it.
 */
export function plan(
  classification: Classification,
  request: SearchRequest,
  backends: readonly Backend[],
  snapshot: LedgerSnapshot,
  now: number,
  allowPaid = true,
): Plan {
  const skipped: SkippedBackend[] = [];
  const candidates: Candidate[] = [];

  backends.forEach((backend, index) => {
    let judged: Judgement;
    try {
      judged = judge(backend, index, classification, request, snapshot, now, allowPaid);
    } catch {
      // A backend whose own getters throw is as good as disabled: the search goes on without it.
      judged = { skip: "disabled" };
    }
    if ("skip" in judged) skipped.push({ backend: backend.id, reason: judged.skip, quotaRelated: false, position: 0 });
    else candidates.push(judged);
  });

  // Exact strings need keyword matching: drop semantic-only backends while a keyword one can run.
  let usable = candidates;
  if (classification.exact && candidates.some((c) => c.excluded === null && !c.semanticOnly)) {
    usable = [];
    for (const c of candidates) {
      if (c.excluded === null && c.semanticOnly) {
        skipped.push({ backend: c.backend.id, reason: "unfit", quotaRelated: false, position: 0 });
      } else {
        usable.push(c);
      }
    }
  }

  usable.sort(compareRanked);

  const order: Backend[] = [];
  for (const c of usable) {
    if (c.excluded === null) {
      order.push(c.backend);
      continue;
    }
    skipped.push({
      backend: c.backend.id,
      reason: c.excluded,
      quotaRelated: c.excluded === "budget" || (c.state.cooldown !== null && QUOTA_REASONS.has(c.state.cooldown.reason)),
      position: order.length,
    });
  }
  return { order, skipped };
}

type Judgement = Candidate | { skip: Exclude<SkipReason, "cooldown" | "budget"> };

/**
 * What the plan needs to know about one backend, read once: every property of `backend` that can throw is read here,
 * so the code that sorts afterwards cannot fail. A throw reaches the caller of this function.
 */
/**
 * A specialist for this search: its specialties include the kind and its `fit`, when it has one, holds. Only a backend
 * that is not general has a `fit`, so the plan skips one that does not fit as `unfit` and execution never meets it.
 */
export function specialistFor(backend: Backend, classification: Classification, request: SearchRequest): boolean {
  return backend.specialties.includes(classification.kind) && (backend.fit === undefined || backend.fit(request, classification));
}

/** `specialistFor`, with a backend whose getters or `fit` throw counted as no specialist. */
export function specialistOrNot(backend: Backend, classification: Classification, request: SearchRequest): boolean {
  try {
    return specialistFor(backend, classification, request);
  } catch {
    return false;
  }
}

function judge(
  backend: Backend,
  index: number,
  classification: Classification,
  request: SearchRequest,
  snapshot: LedgerSnapshot,
  now: number,
  allowPaid: boolean,
): Judgement {
  const state = snapshot[backend.id] ?? NO_STATE;
  const specialist = specialistFor(backend, classification, request);
  if (!backend.enabled()) return { skip: "disabled" };
  const budget = backend.budget;
  if (budget.type === "paid" && !allowPaid) return { skip: "disabled" };
  if (!specialist && !backend.general) return { skip: "unfit" };
  const quality = backend.quality;
  const left = remaining(budget, state.spentInWindow);
  let excluded: Candidate["excluded"] = null;
  if (state.cooldown !== null && state.cooldown.untilTs > now) excluded = "cooldown";
  else if (left !== null && left < backend.costOf(request)) excluded = "budget";
  return {
    backend,
    budget,
    semanticOnly: backend.semanticOnly === true,
    state,
    quality,
    index,
    specialist,
    // A backend that cannot run at all keeps the rank it would have had with allowance, so that `skipped` can say
    // whether the search was answered by a lower choice.
    saving: excluded === null && holdingBack(budget, state, now),
    excluded,
  };
}

/** The order of the plan, shared with page readers (`read/read.ts`): the same steps, so there is one comparator. */
export function compareRanked(a: Ranked, b: Ranked): number {
  return (
    Number(a.budget.type === "paid") - Number(b.budget.type === "paid") ||
    Number(!a.specialist) - Number(!b.specialist) ||
    Number(a.saving) - Number(b.saving) ||
    compareNumbers(latencyKey(a), latencyKey(b)) ||
    compareNumbers(b.quality ?? NO_QUALITY, a.quality ?? NO_QUALITY) ||
    BUDGET_RANK[a.budget.type] - BUDGET_RANK[b.budget.type] ||
    shareLeft(b.budget, b.state.spentInWindow) - shareLeft(a.budget, a.state.spentInWindow) ||
    a.index - b.index
  );
}

/** Stands in for a missing quality: below any score. */
const NO_QUALITY = -1;

/** What a backend without latency samples is taken to need: it ranks with those measured near this. */
export const UNMEASURED_LATENCY_MS = 1500;

/** Latencies within this many milliseconds of each other are the same speed: quality decides between them. */
export const LATENCY_STEP_MS = 250;

/** Holding back allowance: a monthly backend past today's share, or a metered one with under 20% left. */
export function holdingBack(budget: Budget, state: BackendState, now: number): boolean {
  return pacedOut(budget, state.spentInWindow, state.spentToday, now) || lowOnBudget(budget, state.spentInWindow);
}

function latencyKey(c: Ranked): number {
  return Math.round((c.state.medianLatencyMs ?? UNMEASURED_LATENCY_MS) / LATENCY_STEP_MS);
}

function compareNumbers(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}
