import type { Budget } from "../outcome.ts";

const DAY_MS = 86_400_000;

export function startOfUtcDay(ts: number): number {
  return Math.floor(ts / DAY_MS) * DAY_MS;
}

export function nextUtcMidnight(ts: number): number {
  return startOfUtcDay(ts) + DAY_MS;
}

export function startOfUtcMonth(ts: number): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export function nextUtcMonth(ts: number): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/** Start of the budget window containing `now`; null when the budget has no window. */
export function windowStart(budget: Budget, now: number): number | null {
  switch (budget.type) {
    case "daily":
      return startOfUtcDay(now);
    case "monthly":
      return startOfUtcMonth(now);
    case "unmetered":
    case "unknown":
    case "paid":
      return null;
  }
}

/** When the allowance next resets. Unmetered, unknown and paid budgets have no schedule. */
export function windowEnd(budget: Budget, now: number): number | null {
  switch (budget.type) {
    case "daily":
      return nextUtcMidnight(now);
    case "monthly":
      return nextUtcMonth(now);
    case "unmetered":
    case "unknown":
    case "paid":
      return null;
  }
}

/** Days left in the budget window, counting today. Daily budgets always have 1. */
export function daysLeft(budget: Budget, now: number): number {
  if (budget.type !== "monthly") return 1;
  return Math.ceil((nextUtcMonth(now) - startOfUtcDay(now)) / DAY_MS);
}

export function limitOf(budget: Budget): number | null {
  return budget.type === "daily" || budget.type === "monthly" ? budget.limit : null;
}

/** Budget left in the window, or null when the budget is not counted. */
export function remaining(budget: Budget, spentInWindow: number): number | null {
  const limit = limitOf(budget);
  return limit === null ? null : Math.max(0, limit - spentInWindow);
}

/** Share of the allowance left, 0..1. Backends without a counted limit report 1. */
export function shareLeft(budget: Budget, spentInWindow: number): number {
  const limit = limitOf(budget);
  if (limit === null || limit === 0) return 1;
  return Math.max(0, limit - spentInWindow) / limit;
}

/**
 * Monthly pacing: today's share is what was left at the start of today divided by the days left.
 * A backend that has spent that share today is "paced out" and sorts behind the others.
 */
export function pacedOut(budget: Budget, spentInWindow: number, spentToday: number, now: number): boolean {
  if (budget.type !== "monthly") return false;
  const leftAtDayStart = budget.limit - (spentInWindow - spentToday);
  const share = leftAtDayStart / daysLeft(budget, now);
  return spentToday >= share;
}

/** A metered backend with less than this share of its allowance left is not started as a hedge. */
export const LOW_BUDGET_SHARE = 0.2;

/** Metered (daily or monthly) and under `LOW_BUDGET_SHARE` of the allowance left; unmetered and unknown never are. */
export function lowOnBudget(budget: Budget, spentInWindow: number): boolean {
  return limitOf(budget) !== null && shareLeft(budget, spentInWindow) < LOW_BUDGET_SHARE;
}
