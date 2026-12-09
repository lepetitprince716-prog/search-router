// The ledger's arithmetic (SPEC "Ledger": budget left, recent latency and misses, retention) against plain models over
// generated call histories, with budget windows computed by calendar arithmetic.
import { expect, test } from "bun:test";
import fc from "fast-check";
import type { Budget } from "../outcome.ts";
import { daysLeft, lowOnBudget, pacedOut, remaining, shareLeft, windowEnd, windowStart } from "./budget.ts";
import { Ledger, median, NO_STATE, percentile, type CallOutcome, type CallRow } from "./store.ts";

/** Each property runs hundreds of generated cases; on a busy machine that takes several times bun's default of 5 s. */
const PROPERTY_TIMEOUT_MS = 60_000;

const DAY = 86_400_000;
const OUTCOMES: readonly CallOutcome[] = ["hits", "hits", "hits", "empty", "quota", "throttled", "rejected", "failed", "aborted", "blocked", "busy"];

function utcDayStart(ts: number): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
function utcMonthStart(ts: number): number {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

/** A moment in a range that crosses month and year ends. */
const nowArb = fc.integer({ min: Date.UTC(2026, 10, 25), max: Date.UTC(2027, 1, 5) });
/** A limit of 1 comes often: there a share left is all or nothing. */
const meteredArb = fc.oneof(
  fc.oneof(fc.constant(1), fc.integer({ min: 1, max: 50 })).map((limit): Budget => ({ type: "daily", limit })),
  fc.oneof(fc.constant(1), fc.integer({ min: 1, max: 500 })).map((limit): Budget => ({ type: "monthly", limit })),
);
const anyBudgetArb = fc.oneof(meteredArb, fc.constantFrom<Budget>({ type: "unmetered" }, { type: "unknown" }, { type: "paid", usdPerCall: 0.001 }));

function withLedger<T>(body: (ledger: Ledger) => T): T {
  const ledger = new Ledger(":memory:");
  try {
    return body(ledger);
  } finally {
    ledger.close();
  }
}

test("budget left is the limit minus what the backend and the pool it shares spent in the current window", () => {
  // Calls land anywhere in the last 70 days, and often exactly on a window's first millisecond or just before it.
  const callArb = fc.record({
    when: fc.oneof(fc.integer({ min: 0, max: 70 * DAY }), fc.constantFrom("window-start", "before-window", "day-start", "before-day")),
    cost: fc.integer({ min: 0, max: 5 }),
    owner: fc.constantFrom("b", "peer", "other"),
    outcome: fc.constantFrom(...OUTCOMES),
  });
  fc.assert(
    fc.property(nowArb, meteredArb, fc.boolean(), fc.array(callArb, { maxLength: 60 }), (now, budget, shared, calls) => {
      withLedger((ledger) => {
        const start = budget.type === "daily" ? utcDayStart(now) : utcMonthStart(now);
        const at = (when: number | string): number =>
          typeof when === "number" ? now - when : { "window-start": start, "before-window": start - 1, "day-start": utcDayStart(now), "before-day": utcDayStart(now) - 1 }[when]!;
        for (const c of calls) ledger.record({ ts: at(c.when), backend: c.owner, outcome: c.outcome, latencyMs: 5, cost: c.cost, queryHash: "h" });
        const pool = shared ? ["b", "peer"] : ["b"];
        const spent = (since: number) => calls.filter((c) => pool.includes(c.owner) && at(c.when) >= since).reduce((sum, c) => sum + c.cost, 0);
        const state = ledger.stateOf({ id: "b", budget, ...(shared ? { sharedWith: ["peer"] } : {}) }, now);
        expect(state.spentInWindow).toBe(spent(start));
        expect(state.spentToday).toBe(spent(utcDayStart(now)));
        const limit = budget.type === "daily" || budget.type === "monthly" ? budget.limit : 0;
        expect(remaining(budget, state.spentInWindow)).toBe(Math.max(0, limit - spent(start)));
        const share = shareLeft(budget, state.spentInWindow);
        expect(share).toBeGreaterThanOrEqual(0);
        expect(share).toBeLessThanOrEqual(1);
        expect(share).toBe(Math.max(0, limit - spent(start)) / limit);
        expect(lowOnBudget(budget, state.spentInWindow)).toBe(share < 0.2);
      });
    }),
    { numRuns: 400 },
  );
}, PROPERTY_TIMEOUT_MS);

test("a metered backend is low on budget below a fifth of its allowance left, not at it", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 200 }), fc.constantFrom("daily", "monthly"), fc.integer({ min: -2, max: 2 }), (fifth, type, offset) => {
      const limit = 5 * fifth;
      const budget: Budget = { type: type as "daily" | "monthly", limit };
      const spent = 4 * fifth + offset;
      expect(lowOnBudget(budget, spent)).toBe(limit - spent < fifth);
    }),
    { numRuns: 500 },
  );
  for (const budget of [{ type: "unmetered" }, { type: "unknown" }, { type: "paid", usdPerCall: 1 }] as Budget[]) expect(lowOnBudget(budget, 1e9)).toBe(false);
}, PROPERTY_TIMEOUT_MS);

test("a monthly backend is paced out once today's spend reaches what was left at the start of today over the days left, counting today", () => {
  fc.assert(
    fc.property(nowArb, fc.oneof(fc.constant(1), fc.integer({ min: 1, max: 500 })), fc.integer({ min: 0, max: 600 }), fc.integer({ min: 0, max: 60 }), (now, limit, before, today) => {
      const d = new Date(now);
      const days = (Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - utcDayStart(now)) / DAY;
      expect(pacedOut({ type: "monthly", limit }, before + today, today, now)).toBe(today >= (limit - before) / days);
      expect(pacedOut({ type: "daily", limit }, before + today, today, now)).toBe(false);
    }),
    { numRuns: 1000 },
  );
}, PROPERTY_TIMEOUT_MS);

test("a backend the ledger has never seen has the state of one it knows nothing about", () => {
  fc.assert(
    fc.property(nowArb, anyBudgetArb, fc.boolean(), (now, budget, shared) => {
      withLedger((ledger) => {
        ledger.record({ ts: now, backend: "other", outcome: "hits", latencyMs: 5, cost: 1, queryHash: "h" });
        ledger.setCooldown({ backend: "other", untilTs: now + DAY, reason: "throttled" });
        expect(ledger.stateOf({ id: "b", budget, ...(shared ? { sharedWith: ["peer"] } : {}) }, now)).toEqual(NO_STATE);
      });
    }),
    { numRuns: 200 },
  );
}, PROPERTY_TIMEOUT_MS);

test("a backend sharing a pool takes a peer's quota cooldown when it ends later than its own; a peer's other cooldowns stay the peer's", () => {
  // Small ends, so that ends tie and fall on `now`.
  const coolArb = fc.option(fc.record({ until: fc.integer({ min: 0, max: 4 }), reason: fc.constantFrom("quota", "throttled", "failed") }), { nil: null });
  fc.assert(
    fc.property(coolArb, fc.array(coolArb, { minLength: 1, maxLength: 3 }), fc.integer({ min: 0, max: 3 }), (own, peers, now) => {
      withLedger((ledger) => {
        const ids = peers.map((_, i) => `peer${i}`);
        const written = [own, ...peers].map((c, i) => (c === null ? null : { backend: i === 0 ? "b" : ids[i - 1]!, untilTs: c.until, reason: c.reason }));
        for (const c of written) if (c !== null) ledger.setCooldown(c);
        const running = written.map((c) => (c !== null && c.untilTs > now ? c : null));
        let model = running[0]!;
        for (const c of running.slice(1)) if (c !== null && c.reason === "quota" && (model === null || c.untilTs > model.untilTs)) model = c;
        expect(ledger.stateOf({ id: "b", budget: { type: "daily", limit: 10 }, sharedWith: ids }, now).cooldown).toEqual(model);
      });
    }),
    { numRuns: 1000 },
  );
}, PROPERTY_TIMEOUT_MS);

test("counts since a moment include the calls made at that moment", () => {
  const callArb = fc.record({ ts: fc.integer({ min: 0, max: 20 }), owner: fc.constantFrom("a", "b"), outcome: fc.constantFrom(...OUTCOMES), cost: fc.integer({ min: 0, max: 3 }) });
  fc.assert(
    fc.property(fc.array(callArb, { maxLength: 40 }), fc.integer({ min: -1, max: 21 }), (calls, since) => {
      withLedger((ledger) => {
        for (const c of calls) ledger.record({ ts: c.ts, backend: c.owner, outcome: c.outcome, latencyMs: 1, cost: c.cost, queryHash: "h" });
        const counted = calls.filter((c) => c.ts >= since);
        for (const owner of ["a", "b"]) {
          const mine = counted.filter((c) => c.owner === owner);
          expect(ledger.callsSince(owner, since)).toBe(mine.length);
          expect(ledger.spentSince(owner, since)).toBe(mine.reduce((sum, c) => sum + c.cost, 0));
        }
        const groups = new Map<string, { backend: string; outcome: string; calls: number; cost: number }>();
        for (const c of counted) {
          const g = groups.get(`${c.owner} ${c.outcome}`) ?? { backend: c.owner, outcome: c.outcome, calls: 0, cost: 0 };
          groups.set(`${c.owner} ${c.outcome}`, { ...g, calls: g.calls + 1, cost: g.cost + c.cost });
        }
        const order = (x: { backend: string; outcome: string }) => `${x.backend} ${x.outcome}`;
        expect(ledger.summary(since)).toEqual([...groups.values()].sort((x, y) => (order(x) < order(y) ? -1 : 1)));
      });
    }),
    { numRuns: 500 },
  );
}, PROPERTY_TIMEOUT_MS);

test("budget windows hold the moment, follow one another without a gap, and a month has 1 to 31 days left", () => {
  fc.assert(
    fc.property(fc.integer({ min: Date.UTC(1999, 0, 1), max: Date.UTC(2101, 0, 1) }), meteredArb, (now, budget) => {
      const start = windowStart(budget, now)!;
      const end = windowEnd(budget, now)!;
      expect(start).toBeLessThanOrEqual(now);
      expect(now).toBeLessThan(end);
      expect(windowStart(budget, end)).toBe(end);
      expect(windowEnd(budget, start)).toBe(end);
      expect(start).toBe(budget.type === "daily" ? utcDayStart(now) : utcMonthStart(now));
      const left = daysLeft(budget, now);
      expect(left).toBeGreaterThanOrEqual(1);
      expect(left).toBeLessThanOrEqual(budget.type === "daily" ? 1 : 31);
    }),
    { numRuns: 2000 },
  );
}, PROPERTY_TIMEOUT_MS);

test("recent latency and misses come from the newest calls only, in the order they were written", () => {
  // Many hits, so that samples run past 20 and land on 7 and 8; calls in the same millisecond, so ties need the write order.
  const rowArb = fc.record({
    dt: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 5000 })),
    outcome: fc.oneof(fc.constant<CallOutcome>("hits"), fc.constantFrom(...OUTCOMES)),
    latency: fc.double({ min: 0, max: 9000, noNaN: true }),
  });
  fc.assert(
    // fast-check keeps arrays short by default; these need to run past the 20-call samples.
    fc.property(fc.array(rowArb, { maxLength: 70, size: "max" }), (rows) => {
      withLedger((ledger) => {
        let ts = Date.UTC(2026, 11, 1);
        const written: CallRow[] = [];
        for (const r of rows) {
          ts += r.dt;
          const row: CallRow = { ts, backend: "b", outcome: r.outcome, latencyMs: r.latency, cost: 1, queryHash: "h" };
          written.push(row);
          ledger.record(row);
          ledger.record({ ...row, backend: "other", outcome: "hits", latencyMs: 1 });
        }
        const newest = [...written].reverse();
        const hitLatencies = newest.filter((r) => r.outcome === "hits").slice(0, 20).map((r) => Math.round(r.latencyMs));
        const latency = ledger.latency("b");
        expect(latency.medianLatencyMs).toBe(median(hitLatencies));
        expect(latency.p90LatencyMs).toBe(hitLatencies.length < 8 ? null : percentile(hitLatencies, 0.9));
        const recent = newest.filter((r) => r.outcome !== "aborted").slice(0, 20);
        expect(ledger.recent("b")).toEqual({ recentCalls: recent.length, recentMisses: recent.filter((r) => r.outcome !== "hits").length });
        const last = written.at(-1);
        expect(ledger.lastCall("b")).toEqual(last === undefined ? null : { ts: last.ts, outcome: last.outcome });
      });
    }),
    { numRuns: 1500 },
  );
}, PROPERTY_TIMEOUT_MS);

test("the median is the middle of the sorted sample (the mean of the two middle values when even), the percentile its nearest rank", () => {
  fc.assert(
    fc.property(fc.array(fc.integer({ min: -1000, max: 1000 }), { minLength: 1, maxLength: 40 }), fc.double({ min: 0, max: 1, noNaN: true }), (values, p) => {
      const sorted = [...values].sort((a, b) => a - b);
      const half = sorted.length / 2;
      expect(median(values)).toBe(sorted.length % 2 === 1 ? sorted[Math.floor(half)]! : (sorted[half - 1]! + sorted[half]!) / 2);
      const q = percentile(values, p)!;
      expect(values).toContain(q);
      // Nearest rank: the smallest value with at least a share p of the sample at or below it.
      const need = Math.max(1, Math.ceil(p * values.length));
      expect(sorted.filter((v) => v <= q).length).toBeGreaterThanOrEqual(need);
      expect(sorted.filter((v) => v < q).length).toBeLessThan(need);
      expect(percentile(values, 1)).toBe(sorted.at(-1)!);
    }),
    { numRuns: 2000 },
  );
}, PROPERTY_TIMEOUT_MS);

test("pruning deletes exactly the calls before the cut, says how many, and keeps the rest as they were", () => {
  fc.assert(
    fc.property(fc.array(fc.record({ ts: fc.integer({ min: 0, max: 1000 }), owner: fc.constantFrom("a", "b") }), { maxLength: 50 }), fc.integer({ min: -10, max: 1010 }), (calls, cut) => {
      withLedger((ledger) => {
        for (const c of calls) ledger.record({ ts: c.ts, backend: c.owner, outcome: "hits", latencyMs: 1, cost: 1, queryHash: "h" });
        expect(ledger.pruneCallsBefore(cut)).toBe(calls.filter((c) => c.ts < cut).length);
        for (const owner of ["a", "b"]) expect(ledger.callsSince(owner, -1)).toBe(calls.filter((c) => c.owner === owner && c.ts >= cut).length);
      });
    }),
    { numRuns: 500 },
  );
}, PROPERTY_TIMEOUT_MS);
