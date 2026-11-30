import { beforeEach, describe, expect, test } from "bun:test";
import { Ledger, NO_STATE, type BackendState, type LedgerSnapshot } from "../ledger/store.ts";
import { execute, PAIR_WAIT_MS, type ExecConfig, type ExecInput } from "./execute.ts";
import { fake, hit, REQUEST, type FakeBackend } from "./fakes.ts";

// Timing as in execute.test.ts: generous limits, assertions on order and outcome, lower bounds only.
const CONFIG: ExecConfig = { hedgeMs: 40, callTimeoutMs: 4000, deadlineMs: 4500 };

let ledger: Ledger;
beforeEach(() => {
  ledger = new Ledger(":memory:");
});

const MISSES_OFTEN: BackendState = { ...NO_STATE, recentCalls: 6, recentMisses: 3 };
const RELIABLE: BackendState = { ...NO_STATE, recentCalls: 6, recentMisses: 2 };
const NEW: BackendState = { ...NO_STATE, recentCalls: 4, recentMisses: 4 };

function run(backends: FakeBackend[], snapshot: LedgerSnapshot, over: Partial<ExecInput> = {}) {
  return execute({ backends, request: REQUEST, kind: "paper", config: CONFIG, ledger, faults: new Map(), snapshot, ...over });
}
const types = (r: Awaited<ReturnType<typeof run>>) => r.attempts.map((a) => `${a.backend.id}:${a.outcome.type}${a.hedged ? ":hedged" : ""}`);
const specialist = (over: Parameters<typeof fake>[0]) => fake({ general: false, specialties: ["paper"], ...over });

describe("paired start", () => {
  test("a specialist that missed in half of its recent calls starts beside the first general backend", async () => {
    const spec = specialist({ id: "spec", delayMs: 20 });
    const gen = fake({ id: "gen", delayMs: 2000 });
    const r = await run([spec, gen], { spec: MISSES_OFTEN });
    expect(gen.calls).toBe(1);
    expect(types(r)).toEqual(["spec:hits", "gen:aborted:hedged"]);
    expect(r.winner?.id).toBe("spec");
    expect(r.arrivals.map((h) => h.backend)).toEqual(["spec", "spec"]);
  });

  test("general hits wait for the specialist, whose hits then come first", async () => {
    const spec = specialist({ id: "spec", delayMs: 150 });
    const gen = fake({ id: "gen", delayMs: 10 });
    const r = await run([spec, gen], { spec: MISSES_OFTEN });
    expect(types(r)).toEqual(["spec:hits", "gen:hits:hedged"]);
    expect(r.winner?.id).toBe("spec");
    expect(r.arrivals.map((h) => h.backend)).toEqual(["spec", "spec", "gen", "gen"]);
  });

  test("a specialist slower than the wait is stopped and the general hits are taken alone", async () => {
    const spec = specialist({ id: "spec", delayMs: 60_000 });
    const gen = fake({ id: "gen", delayMs: 10 });
    const started = Date.now();
    const r = await run([spec, gen], { spec: MISSES_OFTEN });
    expect(Date.now() - started).toBeGreaterThanOrEqual(PAIR_WAIT_MS);
    expect(types(r)).toEqual(["spec:aborted", "gen:hits:hedged"]);
    expect(r.winner?.id).toBe("gen");
    expect(r.arrivals.map((h) => h.backend)).toEqual(["gen", "gen"]);
  });

  test("a specialist that ends without hits during the wait ends it at once", async () => {
    const spec = specialist({ id: "spec", delayMs: 100, outcome: { type: "empty" } });
    const gen = fake({ id: "gen", delayMs: 10, outcome: { type: "hits", hits: [hit("gen", 1)] } });
    const started = Date.now();
    const r = await run([spec, gen], { spec: MISSES_OFTEN });
    expect(Date.now() - started).toBeLessThan(PAIR_WAIT_MS + 100);
    expect(types(r)).toEqual(["spec:empty", "gen:hits:hedged"]);
    expect(r.winner?.id).toBe("gen");
  });

  test("no third call starts while the pair runs", async () => {
    const spec = specialist({ id: "spec", delayMs: 300, outcome: { type: "empty" } });
    const gen = fake({ id: "gen", delayMs: 300, outcome: { type: "empty" } });
    const third = fake({ id: "third", delayMs: 5 });
    const r = await run([spec, gen, third], { spec: MISSES_OFTEN });
    expect(types(r)).toEqual(["spec:empty", "gen:empty:hedged", "third:hits"]);
    expect(r.attempts[2]!.hedged).toBe(false);
  });

  test("a reliable specialist, or one with under five recent calls, starts alone", async () => {
    for (const state of [RELIABLE, NEW]) {
      const spec = specialist({ id: "spec", delayMs: 10 });
      const gen = fake({ id: "gen" });
      const r = await run([spec, gen], { spec: state });
      expect(types(r)).toEqual(["spec:hits"]);
      expect(gen.calls).toBe(0);
    }
  });

  test("the companion is never paid, low on budget or saving: the first fit one is taken, or none", async () => {
    const paid = fake({ id: "paid", budget: { type: "paid", usdPerCall: 0.001 } });
    const low = fake({ id: "low", budget: { type: "daily", limit: 100 } });
    const ok = fake({ id: "ok", delayMs: 2000 });
    const spec = specialist({ id: "spec", delayMs: 20 });
    const r = await run([spec, paid, low, ok], { spec: MISSES_OFTEN, low: { ...NO_STATE, spentInWindow: 90, spentToday: 90 } });
    expect(types(r)).toEqual(["spec:hits", "ok:aborted:hedged"]);
    expect(paid.calls + low.calls).toBe(0);

    const alone = specialist({ id: "alone", delayMs: 20 });
    const onlyPaid = fake({ id: "only-paid", budget: { type: "paid", usdPerCall: 0.001 } });
    const r2 = await run([alone, onlyPaid], { alone: MISSES_OFTEN });
    expect(types(r2)).toEqual(["alone:hits"]);
  });

  test("a general backend first, or verify, never pairs", async () => {
    const gen = fake({ id: "gen", delayMs: 10 });
    const other = fake({ id: "other" });
    expect(types(await run([gen, other], { gen: MISSES_OFTEN }))).toEqual(["gen:hits"]);

    const spec = specialist({ id: "spec", family: "f1", delayMs: 10 });
    const second = fake({ id: "second", family: "f2", delayMs: 10 });
    const r = await run([spec, second], { spec: MISSES_OFTEN }, { request: { ...REQUEST, need: "verify" } });
    expect(r.attempts.every((a) => !a.hedged)).toBe(true);
  });
});
