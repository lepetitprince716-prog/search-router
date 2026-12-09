// Cooldowns against a model written from the SPEC's table ("Execution", cooldowns set by outcomes; "Types", five
// rejected in a row; "Ledger", which calls end which streak), over generated call sequences on one backend.
import { expect, test } from "bun:test";
import fc from "fast-check";
import { Ledger, type CallOutcome } from "../ledger/store.ts";
import { MAX_COOLDOWN_MS, type Budget, type Outcome } from "../outcome.ts";
import { cooldownFor, settleCall } from "./cooldown.ts";

/** Each property runs hundreds of generated cases; on a busy machine that takes several times bun's default of 5 s. */
const PROPERTY_TIMEOUT_MS = 60_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LADDER = [MINUTE, 5 * MINUTE, 30 * MINUTE, 6 * HOUR];

type Kind = "hits" | "empty" | "quota" | "throttled" | "rejected" | "failed-transient" | "failed-permanent" | "aborted" | "blocked" | "busy";
interface Step {
  dt: number;
  kind: Kind;
  /** Retry-After for a throttle, `null` when the service gave none; may be 0, negative or not a number. */
  retryAfterMs: number | null;
  /** A quota's reset time relative to the call, `null` when the service gave none; may be the call itself or lie in the past. */
  resumeIn: number | null;
}

const stepArb: fc.Arbitrary<Step> = fc.record({
  // A throttle exactly a day old is still part of the run; one a millisecond older is not.
  dt: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 2 * MINUTE }), fc.integer({ min: 2 * MINUTE, max: 8 * HOUR }), fc.integer({ min: DAY - HOUR, max: DAY + 2 * HOUR }), fc.constantFrom(DAY, DAY + 1)),
  kind: fc.constantFrom<Kind>("hits", "empty", "quota", "throttled", "throttled", "rejected", "rejected", "failed-transient", "failed-transient", "failed-permanent", "aborted", "blocked", "busy"),
  retryAfterMs: fc.option(fc.oneof(fc.constant(0), fc.integer({ min: -5000, max: 40 * DAY }), fc.constant(Number.NaN)), { nil: null }),
  resumeIn: fc.option(fc.oneof(fc.constant(0), fc.integer({ min: -HOUR, max: 40 * DAY })), { nil: null }),
});

/** Steps that build and break streaks: failures, rejections and throttles in a row with aborted calls between them. */
const streakStepArb: fc.Arbitrary<Step> = fc.record({
  dt: fc.integer({ min: 0, max: 3 * MINUTE }),
  kind: fc.constantFrom<Kind>("failed-transient", "rejected", "throttled", "aborted", "aborted", "empty", "blocked"),
  retryAfterMs: fc.constant(null),
  resumeIn: fc.constant(null),
});

const budgetArb = fc.constantFrom<Budget>({ type: "daily", limit: 100 }, { type: "monthly", limit: 1000 }, { type: "unknown" }, { type: "unmetered" }, { type: "paid", usdPerCall: 0.001 });

function outcomeOf(step: Step, now: number): Outcome | null {
  switch (step.kind) {
    case "hits":
      return { type: "hits", hits: [{ title: "t", url: "https://example.com/", snippet: "s", date: null, backend: "b" }] };
    case "empty":
      return { type: "empty" };
    case "quota":
      return { type: "quota", resumeAt: step.resumeIn === null ? null : now + step.resumeIn, detail: "q" };
    case "throttled":
      return { type: "throttled", retryAfterMs: step.retryAfterMs, detail: "t" };
    case "rejected":
      return { type: "rejected", detail: "r" };
    case "failed-transient":
      return { type: "failed", transient: true, detail: "f" };
    case "failed-permanent":
      return { type: "failed", transient: false, detail: "p" };
    case "aborted":
    case "blocked":
    case "busy":
      return null;
  }
}

const rowOutcome = (kind: Kind): CallOutcome => (kind.startsWith("failed") ? "failed" : (kind as CallOutcome));

/** The next 00:00 UTC and the next 1st of a month, 00:00 UTC, by calendar arithmetic. */
function nextMidnight(ts: number): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}
function nextMonth(ts: number): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

interface Seen {
  kind: Kind;
  at: number;
}

/** Newest first, aborted calls left out: the calls that make "in a row". */
function inRow(history: readonly Seen[]): Seen[] {
  return history.filter((s) => s.kind !== "aborted").reverse();
}

function leading(history: readonly Seen[], kind: Kind): number {
  let n = 0;
  for (const s of inRow(history)) {
    if (s.kind !== kind) break;
    n++;
  }
  return n;
}

/** Throttles since the last answered call (hits or empty), counting only those of the last 24 hours. */
function throttleRun(history: readonly Seen[], now: number): number {
  let n = 0;
  for (const s of [...history].reverse()) {
    if (s.at < now - DAY) continue;
    if (s.kind === "hits" || s.kind === "empty") break;
    if (s.kind === "throttled") n++;
  }
  return n;
}

function expected(step: Step, history: readonly Seen[], budget: Budget, now: number): { until: number; reason: string } | null {
  switch (step.kind) {
    case "quota": {
      const resumeAt = step.resumeIn === null ? null : now + step.resumeIn;
      if (resumeAt !== null && resumeAt > now) return { until: Math.min(resumeAt, now + MAX_COOLDOWN_MS), reason: "quota" };
      const until = budget.type === "daily" ? nextMidnight(now) : budget.type === "monthly" ? nextMonth(now) : now + 6 * HOUR;
      return { until, reason: "quota" };
    }
    case "throttled": {
      const retry = step.retryAfterMs;
      if (retry !== null && retry >= 0) return { until: now + Math.min(retry, MAX_COOLDOWN_MS), reason: "throttled" };
      const run = throttleRun(history, now);
      return { until: now + LADDER[Math.min(Math.max(run, 1), LADDER.length) - 1]!, reason: "throttled" };
    }
    case "rejected":
      return leading(history, "rejected") >= 5 ? { until: now + HOUR, reason: "failed-permanent" } : null;
    case "failed-permanent":
      return { until: now + HOUR, reason: "failed-permanent" };
    case "failed-transient":
      return leading(history, "failed-transient") >= 3 ? { until: now + 5 * MINUTE, reason: "failed" } : null;
    default:
      return null;
  }
}

test("the ledger's cooldown after every call is the one the SPEC's table gives, never shortened by a later one", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2030, 11, 31) }),
      budgetArb,
      fc.oneof(fc.array(stepArb, { minLength: 1, maxLength: 40 }), fc.array(streakStepArb, { minLength: 1, maxLength: 40 })),
      (start, budget, steps) => {
        const ledger = new Ledger(":memory:");
        const subject = { id: "b", budget };
        const history: Seen[] = [];
        let model: { until: number; reason: string } | null = null;
        let now = start;
        try {
          for (const step of steps) {
            now += step.dt;
            history.push({ kind: step.kind, at: now });
            const outcome = outcomeOf(step, now);
            settleCall(ledger, subject, { ts: now, backend: "b", outcome: rowOutcome(step.kind), latencyMs: 10, cost: 1, queryHash: "h" }, outcome);
            const next = expected(step, history, budget, now);
            if (next !== null && (model === null || next.until >= model.until)) model = next;
            const actual = ledger.cooldown("b", now);
            expect(actual === null ? null : { until: actual.untilTs, reason: actual.reason }).toEqual(model !== null && model.until > now ? model : null);
          }
        } finally {
          ledger.close();
        }
      },
    ),
    { numRuns: 1000 },
  );
}, PROPERTY_TIMEOUT_MS);

test("a cooldown write keeps the longest end, and of equally long ones the reason written last", () => {
  const writeArb = fc.record({ until: fc.integer({ min: 1, max: 4 }), reason: fc.constantFrom("quota", "throttled", "failed", "failed-permanent") });
  fc.assert(
    fc.property(fc.array(writeArb, { minLength: 1, maxLength: 12 }), (writes) => {
      const ledger = new Ledger(":memory:");
      try {
        for (const w of writes) ledger.setCooldown({ backend: "b", untilTs: w.until, reason: w.reason });
        const longest = Math.max(...writes.map((w) => w.until));
        const last = writes.filter((w) => w.until === longest).at(-1)!;
        expect(ledger.cooldown("b", 0)).toEqual({ backend: "b", untilTs: longest, reason: last.reason });
      } finally {
        ledger.close();
      }
    }),
    { numRuns: 500 },
  );
}, PROPERTY_TIMEOUT_MS);

test("the list of running cooldowns holds each one up to the moment it ends, not at it, in backend order", () => {
  fc.assert(
    fc.property(fc.uniqueArray(fc.constantFrom("c", "a", "b"), { minLength: 1, maxLength: 3 }), fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 3, maxLength: 3 }), fc.integer({ min: 0, max: 5 }), (ids, ends, now) => {
      const ledger = new Ledger(":memory:");
      try {
        const written = ids.map((backend, i) => ({ backend, untilTs: ends[i]!, reason: "throttled" }));
        for (const c of written) ledger.setCooldown(c);
        const running = written.filter((c) => c.untilTs > now).sort((x, y) => (x.backend < y.backend ? -1 : 1));
        expect(ledger.cooldowns(now)).toEqual(running);
      } finally {
        ledger.close();
      }
    }),
    { numRuns: 300 },
  );
}, PROPERTY_TIMEOUT_MS);

test("every cooldown an outcome sets ends no earlier than the call and within 31 days of it", () => {
  const outcomeArb = fc.oneof(
    fc.constant<Outcome>({ type: "empty" }),
    fc.record({ type: fc.constant("quota" as const), resumeAt: fc.option(fc.double({ min: -1e15, max: 1e16, noNaN: false }), { nil: null }), detail: fc.constant("q") }),
    fc.record({ type: fc.constant("throttled" as const), retryAfterMs: fc.option(fc.double({ min: -1e12, max: 1e14, noNaN: false }), { nil: null }), detail: fc.constant("t") }),
    fc.constant<Outcome>({ type: "rejected", detail: "r" }),
    fc.boolean().map((transient): Outcome => ({ type: "failed", transient, detail: "f" })),
  );
  fc.assert(
    fc.property(outcomeArb, budgetArb, fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2100, 0, 1) }), fc.integer({ min: 0, max: 60 }), (outcome, budget, now, streak) => {
      const cooldown = cooldownFor(outcome, { id: "b", budget }, now, streak);
      if (cooldown === null) return;
      expect(Number.isFinite(cooldown.untilTs)).toBe(true);
      // A Retry-After of 0 is a whole number of seconds: a cooldown that ends at the call itself.
      expect(cooldown.untilTs).toBeGreaterThanOrEqual(now);
      expect(cooldown.untilTs).toBeLessThanOrEqual(now + MAX_COOLDOWN_MS);
    }),
    { numRuns: 2000 },
  );
}, PROPERTY_TIMEOUT_MS);
