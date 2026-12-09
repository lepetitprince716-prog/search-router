// Properties of hedged execution (SPEC "Execution", "Fan-out") over generated plans, on virtual time: every backend's
// latency, answer and budget, the history that decides hedge delays and paired starts, and the configuration vary.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fc from "fast-check";
import { lowOnBudget } from "../ledger/budget.ts";
import { Ledger, NO_STATE, type BackendState, type CallRow } from "../ledger/store.ts";
import type { Backend, Budget, Kind, Need, Outcome } from "../outcome.ts";
import { execute, type ExecConfig } from "./execute.ts";
import { holdingBack } from "./plan.ts";
import { hits, REQUEST } from "./fakes.ts";
import { VirtualTime } from "./virtual-time.ts";

/** Each property runs hundreds of generated cases; on a busy machine that takes several times bun's default of 5 s. */
const PROPERTY_TIMEOUT_MS = 60_000;

const KIND: Kind = "paper";

type Answer = { kind: "outcome"; outcome: Outcome } | { kind: "throws" } | { kind: "hangs" };

interface Spec {
  family: string;
  specialist: boolean;
  budget: Budget;
  spent: number;
  cost: number;
  latency: number;
  answer: Answer;
  ignoresAbort: boolean;
  history: Pick<BackendState, "medianLatencyMs" | "p90LatencyMs" | "recentCalls" | "recentMisses">;
}

const answerArb: fc.Arbitrary<Answer> = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 1, max: 3 }).map((n): Answer => ({ kind: "outcome", outcome: hits("x", n) })) },
  { weight: 2, arbitrary: fc.constant<Answer>({ kind: "outcome", outcome: { type: "empty" } }) },
  {
    weight: 3,
    arbitrary: fc
      .constantFrom<Outcome>(
        { type: "quota", resumeAt: null, detail: "q" },
        { type: "throttled", retryAfterMs: 1000, detail: "t" },
        { type: "rejected", detail: "r" },
        { type: "failed", transient: true, detail: "f" },
        { type: "failed", transient: false, detail: "p" },
      )
      .map((outcome): Answer => ({ kind: "outcome", outcome })),
  },
  { weight: 1, arbitrary: fc.constant<Answer>({ kind: "throws" }) },
  { weight: 1, arbitrary: fc.constant<Answer>({ kind: "hangs" }) },
);

const budgetArb: fc.Arbitrary<{ budget: Budget; spent: number }> = fc.oneof(
  fc.constant({ budget: { type: "unmetered" } as Budget, spent: 0 }),
  fc.constant({ budget: { type: "unknown" } as Budget, spent: 0 }),
  fc.integer({ min: 1, max: 100 }).chain((limit) => fc.integer({ min: 0, max: limit }).map((spent) => ({ budget: { type: "daily", limit } as Budget, spent }))),
  fc.integer({ min: 1, max: 1000 }).chain((limit) => fc.integer({ min: 0, max: limit }).map((spent) => ({ budget: { type: "monthly", limit } as Budget, spent }))),
  fc.constant({ budget: { type: "paid", usdPerCall: 0.001 } as Budget, spent: 0 }),
);

const specArb: fc.Arbitrary<Spec> = fc
  .record({
    family: fc.constantFrom("a", "b", "c"),
    specialist: fc.boolean(),
    priced: budgetArb,
    cost: fc.integer({ min: 0, max: 3 }),
    latency: fc.integer({ min: 0, max: 4000 }),
    answer: answerArb,
    ignoresAbort: fc.boolean(),
    median: fc.option(fc.integer({ min: 50, max: 4000 }), { nil: null }),
    p90: fc.option(fc.integer({ min: 50, max: 6000 }), { nil: null }),
    recentCalls: fc.integer({ min: 0, max: 20 }),
    missShare: fc.double({ min: 0, max: 1, noNaN: true }),
  })
  .map(({ priced, median, p90, recentCalls, missShare, ...rest }) => ({
    ...rest,
    budget: priced.budget,
    spent: priced.spent,
    history: { medianLatencyMs: median, p90LatencyMs: p90, recentCalls, recentMisses: Math.round(recentCalls * missShare) },
  }));

const scenarioArb = fc.record({
  // `plan` puts every paid backend after the free ones (SPEC "Plan"); the executor is only ever handed such an order.
  specs: fc.array(specArb, { minLength: 1, maxLength: 5 }).map((specs) => [
    ...specs.filter((s) => s.budget.type !== "paid"),
    ...specs.filter((s) => s.budget.type === "paid"),
  ]),
  need: fc.constantFrom<Need>("quick", "verify"),
  config: fc.record<ExecConfig>({
    hedgeMs: fc.option(fc.integer({ min: 0, max: 3000 }), { nil: null }),
    callTimeoutMs: fc.integer({ min: 50, max: 8000 }),
    deadlineMs: fc.integer({ min: 50, max: 10_000 }),
  }),
});

function backendOf(id: string, spec: Spec, calls: Map<string, number>): Backend {
  return {
    id,
    family: spec.family,
    specialties: spec.specialist ? [KIND] : [],
    general: true,
    semanticOnly: false,
    quality: null,
    budget: spec.budget,
    costOf: () => spec.cost,
    enabled: () => true,
    search(_req, signal) {
      calls.set(id, (calls.get(id) ?? 0) + 1);
      return new Promise<Outcome>((resolve, reject) => {
        const aborted = () => resolve({ type: "failed", transient: true, detail: "aborted" });
        if (spec.answer.kind === "hangs") {
          if (!spec.ignoresAbort) signal.addEventListener("abort", aborted);
          return;
        }
        const answer = spec.answer;
        const timer = setTimeout(() => (answer.kind === "throws" ? reject(new Error("boom")) : resolve(answer.outcome.type === "hits" ? hits(id, answer.outcome.hits.length) : answer.outcome)), spec.latency);
        if (!spec.ignoresAbort) {
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            aborted();
          });
        }
      });
    },
  };
}

let vt: VirtualTime;
beforeEach(() => {
  vt = new VirtualTime();
  vt.install();
  spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vt.uninstall();
});

type Scenario = { specs: Spec[]; need: Need; config: ExecConfig };

async function holdsRules({ specs, need, config }: Scenario): Promise<void> {
  vt.now = 0;
  const ids = specs.map((_, i) => `b${i}`);
  const byId = new Map(ids.map((id, i) => [id, specs[i]!]));
  const calls = new Map<string, number>();
  const backends = ids.map((id, i) => backendOf(id, specs[i]!, calls));
  const snapshot = Object.fromEntries(ids.map((id, i) => [id, { ...NO_STATE, ...specs[i]!.history, spentInWindow: specs[i]!.spent }]));
  const ledger = new Ledger(":memory:");
  const rows: CallRow[] = [];
  const record = ledger.record.bind(ledger);
  ledger.record = (row) => {
    rows.push(row);
    record(row);
  };

  const result = await vt.run(
    execute({ backends, request: { ...REQUEST, need }, kind: KIND, config, ledger, snapshot, faults: new Map(), now: () => vt.now }),
  );
  const endedAt = vt.now;
  ledger.close();

  // The search ends by its deadline, whatever the backends do.
  expect(endedAt).toBeLessThanOrEqual(config.deadlineMs);
  // Each backend is called at most once, and every call that started is in the ledger once, as it ended.
  for (const n of calls.values()) expect(n).toBe(1);
  expect(rows.map((r) => r.backend).sort()).toEqual(result.attempts.map((a) => a.backend.id).sort());
  for (const attempt of result.attempts) {
    expect(rows.find((r) => r.backend === attempt.backend.id)!.outcome).toBe(attempt.outcome.type);
  }

  const span = new Map(rows.map((r) => [r.backend, { start: r.ts - r.latencyMs, end: r.ts }]));
  const startOf = (id: string) => span.get(id)!.start;
  const endOf = (id: string) => span.get(id)!.end;

  for (const row of rows) {
    const spec = byId.get(row.backend)!;
    // Paid backends bill only answered calls; everything else is charged in full, aborted calls included.
    const billed = spec.budget.type === "paid" && row.outcome !== "hits" && row.outcome !== "empty" ? 0 : spec.cost;
    expect(row.cost).toBe(billed);
  }

  result.attempts.forEach((attempt, i) => {
    const spec = byId.get(attempt.backend.id)!;
    if (i === 0) expect(attempt.hedged).toBe(false);
    // A hedge spends allowance for speed: never money, never the last fifth of a metered allowance.
    if (attempt.hedged) {
      expect(spec.budget.type).not.toBe("paid");
      expect(lowOnBudget(spec.budget, spec.spent)).toBe(false);
    }
    // A paid backend starts alone, once every call before it has ended without hits, and nothing starts beside it.
    if (spec.budget.type === "paid") {
      const s = startOf(attempt.backend.id);
      result.attempts.forEach((other, j) => {
        if (j < i) {
          expect(endOf(other.backend.id)).toBeLessThanOrEqual(s);
          expect(other.outcome.type).not.toBe("hits");
        } else if (j > i) {
          expect(startOf(other.backend.id)).toBeGreaterThanOrEqual(endOf(attempt.backend.id));
        }
      });
    }
  });

  const overlapAt = (t: number) => rows.filter((r) => startOf(r.backend) <= t && endOf(r.backend) > t).length;
  if (need === "verify") {
    // verify runs two backends of different families at a time, never more.
    for (const r of rows) expect(overlapAt(startOf(r.backend))).toBeLessThanOrEqual(2);
  } else {
    // SPEC "Fan-out": a specialist first that missed in half of its last five or more calls starts beside the first
    // general backend that is free, not low on budget and not saving.
    const lead = specs[0]!;
    const specialist = (x: Spec) => x.specialist && x.budget.type !== "paid";
    const missesOften = lead.history.recentCalls >= 5 && lead.history.recentMisses * 2 >= lead.history.recentCalls;
    const companion = specs.findIndex(
      (x, i) => i > 0 && !specialist(x) && x.budget.type !== "paid" && !lowOnBudget(x.budget, x.spent) && !holdingBack(x.budget, { ...NO_STATE, spentInWindow: x.spent }, 0),
    );
    const [first, second] = result.attempts;
    if (specialist(lead) && missesOften && companion > 0 && first !== undefined) {
      expect(second?.backend.id).toBe(ids[companion]);
      expect(second!.hedged).toBe(true);
      expect(startOf(second!.backend.id)).toBe(startOf(first.backend.id));
      // While a paired start runs, no third call starts.
      const pairEnd = Math.max(endOf(first.backend.id), endOf(second!.backend.id));
      for (const a of result.attempts.slice(2)) expect(startOf(a.backend.id)).toBeGreaterThanOrEqual(pairEnd);
    } else {
      // Without a pair the first hits end the search: one answer with hits, and it is the winner's.
      const withHits = rows.filter((r) => r.outcome === "hits");
      expect(withHits.length).toBeLessThanOrEqual(1);
      expect(result.winner?.id ?? null).toBe(withHits[0]?.backend ?? null);
      expect(result.arrivals.every((h) => h.backend === withHits[0]?.backend)).toBe(true);
    }
    // The first planned backend answering hits in time is enough for an answer.
    if (lead.answer.kind === "outcome" && lead.answer.outcome.type === "hits" && lead.latency < Math.min(config.callTimeoutMs, config.deadlineMs)) {
      expect(result.winner).not.toBeNull();
    }
  }
}

test("hedged execution keeps its rules for any plan, answers, budgets, history and configuration", async () => {
  await fc.assert(fc.asyncProperty(scenarioArb, holdsRules), { numRuns: 400 });
}, PROPERTY_TIMEOUT_MS);

/** Plans that start with a specialist that misses often and has a free general backend to pair with. */
const pairedArb: fc.Arbitrary<Scenario> = fc
  .record({
    lead: specArb,
    companion: specArb,
    rest: fc.array(specArb, { maxLength: 3 }),
    calls: fc.integer({ min: 5, max: 20 }),
    config: scenarioArb.map((x) => x.config),
  })
  .map(({ lead, companion, rest, calls, config }) => ({
    specs: [
      { ...lead, specialist: true, budget: { type: "unmetered" } as Budget, spent: 0, history: { ...lead.history, recentCalls: calls, recentMisses: calls } },
      { ...companion, specialist: false, budget: { type: "unmetered" } as Budget, spent: 0 },
      ...rest.filter((x) => x.budget.type !== "paid"),
      ...rest.filter((x) => x.budget.type === "paid"),
    ],
    need: "quick" as Need,
    config,
  }));

test("a paired start keeps the same rules, and no third call starts while the pair runs", async () => {
  await fc.assert(fc.asyncProperty(pairedArb, holdsRules), { numRuns: 300 });
}, PROPERTY_TIMEOUT_MS);
