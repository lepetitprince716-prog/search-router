import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Ledger } from "../ledger/store.ts";
import type { Backend, Outcome } from "../outcome.ts";
import { DEFAULT_EXEC_CONFIG, execute, hedgeDelayMs, keepOnSite, type ExecConfig, type ExecInput } from "./execute.ts";
import { fake, hits, REQUEST, type FakeBackend } from "./fakes.ts";
import type { Faults } from "./faults.ts";

// Generous limits: on a loaded machine a timer can fire late, and a late call timeout must not decide a test that is
// about something else. The tests that are about a limit set their own. What the tests below assert is order and
// outcome, never how long something took, except for a lower bound (a timer never fires early).
const CONFIG: ExecConfig = { hedgeMs: 40, callTimeoutMs: 4000, deadlineMs: 4500 };
const NO_FAULTS: Faults = new Map();

let ledger: Ledger;
beforeEach(() => {
  ledger = new Ledger(":memory:");
});

function run(backends: FakeBackend[], over: Partial<ExecInput> = {}) {
  const snapshot = over.snapshot ?? ledger.snapshot(backends, (over.now ?? Date.now)());
  return execute({ backends, request: REQUEST, kind: "other", config: CONFIG, ledger, faults: NO_FAULTS, ...over, snapshot });
}
const types = (r: Awaited<ReturnType<typeof run>>) => r.attempts.map((a) => `${a.backend.id}:${a.outcome.type}`);

describe("quick mode", () => {
  test("the first backend is enough when it is fast; the second is never started", async () => {
    const a = fake({ id: "a", delayMs: 5 });
    const b = fake({ id: "b" });
    const r = await run([a, b]);
    expect(r.winner?.id).toBe("a");
    expect(b.calls).toBe(0);
    expect(types(r)).toEqual(["a:hits"]);
  });

  test("a first backend slower than the hedge delay starts the second; the first to arrive wins", async () => {
    const a = fake({ id: "a", delayMs: 60_000 });
    const b = fake({ id: "b", delayMs: 10 });
    const r = await run([a, b]);
    // `a` would take a minute: that the search ended with `b`'s hits and `a` stopped is the proof that it did not wait.
    expect(r.winner?.id).toBe("b");
    expect(types(r)).toEqual(["a:aborted", "b:hits"]);
    expect(a.aborted).toBe(true);
    expect(r.attempts[0]!.latencyMs).toBeGreaterThanOrEqual(r.attempts[1]!.latencyMs);
    expect(r.arrivals.every((h) => h.backend === "b")).toBe(true);
  });

  test("a slow first backend still wins if it arrives before the hedge answers", async () => {
    const a = fake({ id: "a", delayMs: 70 });
    const b = fake({ id: "b", delayMs: 200 });
    const r = await run([a, b]);
    expect(r.winner?.id).toBe("a");
    expect(types(r)).toEqual(["a:hits", "b:aborted"]);
  });

  test("the hedge delay is respected before the second starts", async () => {
    const a = fake({ id: "a", delayMs: 100 });
    const b = fake({ id: "b", delayMs: 500 });
    const slowHedge = { ...CONFIG, hedgeMs: 3000 };
    const r = await run([a, b], { config: slowHedge });
    expect(r.winner?.id).toBe("a");
    expect(b.calls).toBe(0);
  });

  const failures: [string, Outcome][] = [
    ["empty", { type: "empty" }],
    ["quota", { type: "quota", resumeAt: null, detail: "x" }],
    ["throttled", { type: "throttled", retryAfterMs: null, detail: "x" }],
    ["failed", { type: "failed", transient: true, detail: "x" }],
  ];
  test.each(failures)("%s starts the next backend at once, without waiting for the hedge delay", async (name, outcome) => {
    const a = fake({ id: "a", outcome, delayMs: 5 });
    const b = fake({ id: "b", delayMs: 5 });
    // The hedge delay is longer than the search may last: `b` can only have started because `a` ended.
    const r = await run([a, b], { config: { ...CONFIG, hedgeMs: 60_000 } });
    expect(types(r)).toEqual([`a:${name}`, "b:hits"]);
    expect(r.attempts.map((x) => x.hedged)).toEqual([false, false]);
    expect(r.winner?.id).toBe("b");
  });

  test("every backend failing leaves no winner and lists every attempt", async () => {
    const a = fake({ id: "a", outcome: { type: "empty" } });
    const b = fake({ id: "b", outcome: { type: "failed", transient: false, detail: "x" } });
    const c = fake({ id: "c", outcome: { type: "quota", resumeAt: null, detail: "x" } });
    const r = await run([a, b, c]);
    expect(r.winner).toBeNull();
    expect(r.arrivals).toEqual([]);
    expect(types(r)).toEqual(["a:empty", "b:failed", "c:quota"]);
  });

  test("an empty plan returns at once", async () => {
    const r = await run([]);
    expect(r).toEqual({ attempts: [], arrivals: [], winner: null });
  });

  test("a backend that throws becomes a transient failure", async () => {
    const a = fake({ id: "a" });
    a.search = () => {
      throw new Error("kaboom");
    };
    const b = fake({ id: "b" });
    const r = await run([a, b]);
    expect(r.attempts[0]!.outcome).toMatchObject({ type: "failed", transient: true });
    expect(r.winner?.id).toBe("b");
  });

  test("the per-call timeout turns a hung backend into a failure and moves on", async () => {
    const a = fake({ id: "a", delayMs: 5000 });
    const b = fake({ id: "b", delayMs: 5 });
    const r = await run([a, b], { config: { hedgeMs: 5000, callTimeoutMs: 60, deadlineMs: 2000 } });
    expect(r.attempts[0]!.outcome).toMatchObject({ type: "failed", transient: true, detail: "call timed out" });
    expect(r.winner?.id).toBe("b");
  });

  test("a backend that ignores its abort signal cannot hold the search", async () => {
    const a = fake({ id: "a" });
    a.search = () => new Promise<Outcome>(() => {});
    // The deadline is far past the test's own limit: only the call timeout can end this search in time.
    const r = await run([a], { config: { hedgeMs: 60_000, callTimeoutMs: 50, deadlineMs: 60_000 } });
    expect(types(r)).toEqual(["a:failed"]);
    expect(r.attempts[0]!.outcome).toMatchObject({ type: "failed", transient: true, detail: "call timed out" });
  });

  test("the overall deadline aborts what is still running", async () => {
    const a = fake({ id: "a", delayMs: 60_000 });
    const b = fake({ id: "b", delayMs: 60_000 });
    const t0 = performance.now();
    const r = await run([a, b], { config: { hedgeMs: 20, callTimeoutMs: 60_000, deadlineMs: 120 } });
    const took = performance.now() - t0;
    // The calls take a minute and may not time out: the deadline ended the search. A timer never fires early, so the
    // lower bound holds on any machine; the upper one is far below what the calls would take and below the test limit.
    expect(took).toBeGreaterThanOrEqual(100);
    expect(took).toBeLessThan(4000);
    expect(types(r)).toEqual(["a:aborted", "b:aborted"]);
    expect(r.winner).toBeNull();
  });

  test("default configuration is the SPEC's", () => {
    expect(DEFAULT_EXEC_CONFIG).toEqual({ hedgeMs: null, callTimeoutMs: 8000, deadlineMs: 10_000 });
  });
});

describe("paid backends", () => {
  const PAID = { type: "paid", usdPerCall: 0.00075 } as const;
  const quota: Outcome = { type: "quota", resumeAt: null, detail: "used up" };

  test("a slow first backend does not start the paid one as a hedge", async () => {
    const a = fake({ id: "a", delayMs: 300 });
    const paid = fake({ id: "paid", budget: PAID, cost: 0.00075 });
    const r = await run([a, paid]);
    expect(r.winner?.id).toBe("a");
    expect(paid.calls).toBe(0);
    expect(types(r)).toEqual(["a:hits"]);
  });

  test("it starts only after every free backend ended without hits, and records its price", async () => {
    const a = fake({ id: "a", outcome: quota });
    const b = fake({ id: "b", outcome: quota, budget: { type: "daily", limit: 100 } });
    const paid = fake({ id: "paid", budget: PAID, cost: 0.00075 });
    const r = await run([a, b, paid]);
    expect(types(r)).toEqual(["a:quota", "b:quota", "paid:hits"]);
    expect(r.winner?.id).toBe("paid");
    expect(r.attempts.map((x) => x.hedged)).toEqual([false, false, false]);
    expect(ledger.summary(0)).toContainEqual({ backend: "paid", outcome: "hits", calls: 1, cost: 0.00075 });
  });

  test("it waits for a free backend that is still running when another one has ended", async () => {
    const slow = fake({ id: "slow", delayMs: 150, outcome: { type: "empty" } });
    const hedge = fake({ id: "hedge", delayMs: 5, outcome: quota });
    const paid = fake({ id: "paid", budget: PAID });
    const r = await run([slow, hedge, paid]);
    expect(types(r)).toEqual(["slow:empty", "hedge:quota", "paid:hits"]);
    expect(r.attempts[2]!.hedged).toBe(false);
    const slowEnded = r.attempts[0]!.latencyMs;
    expect(slowEnded).toBeGreaterThanOrEqual(100);
  });

  test("a paid backend is not a specialist and is not paired with the specialist's successor", async () => {
    const spec = fake({ id: "spec", general: false, specialties: ["paper"], outcome: { type: "empty" } });
    const paid = fake({ id: "paid", budget: PAID, specialties: ["paper"] });
    const general = fake({ id: "gen", delayMs: 60, outcome: { type: "empty" } });
    const r = await run([spec, general, paid], { kind: "paper" });
    expect(types(r)).toEqual(["spec:empty", "gen:empty", "paid:hits"]);
    expect(r.attempts[2]!.hedged).toBe(false);
  });

  test("nothing is spent on it while an earlier call has hits", async () => {
    const a = fake({ id: "a", delayMs: 100 });
    const b = fake({ id: "b", outcome: quota });
    const paid = fake({ id: "paid", budget: PAID });
    await run([a, b, paid]);
    expect(paid.calls).toBe(0);
  });

  test("verify does not pair it with the first backend or call it in as the second family", async () => {
    const a = fake({ id: "a", family: "f1", delayMs: 30 });
    const paid = fake({ id: "paid", family: "f2", budget: PAID });
    const verify = { ...REQUEST, need: "verify" as const };
    const r = await run([a, paid], { request: verify });
    expect(types(r)).toEqual(["a:hits"]);
    expect(paid.calls).toBe(0);
  });

  test("verify: when the free ones return nothing the paid one is a last resort", async () => {
    const a = fake({ id: "a", family: "f1", outcome: quota });
    const b = fake({ id: "b", family: "f2", outcome: { type: "empty" } });
    const paid = fake({ id: "paid", family: "f3", budget: PAID });
    const verify = { ...REQUEST, need: "verify" as const };
    const r = await run([a, b, paid], { request: verify });
    expect(types(r)).toEqual(["a:quota", "b:empty", "paid:hits"]);
  });
});

describe("verify mode", () => {
  const verify = { ...REQUEST, need: "verify" as const };

  test("starts two backends of different families together and waits for both", async () => {
    const a = fake({ id: "a", family: "f1", delayMs: 80 });
    const a2 = fake({ id: "a2", family: "f1", delayMs: 5 });
    const b = fake({ id: "b", family: "f2", delayMs: 10 });
    const r = await run([a, a2, b], { request: verify });
    expect(types(r)).toEqual(["a:hits", "b:hits"]);
    expect(a2.calls).toBe(0);
    expect(r.winner?.id).toBe("b");
    expect(new Set(r.arrivals.map((h) => h.backend))).toEqual(new Set(["a", "b"]));
    expect(a.aborted || b.aborted).toBe(false);
  });

  test("the second backend of the plan starts with the first when its family differs", async () => {
    const a = fake({ id: "a", family: "f1", delayMs: 300 });
    const b = fake({ id: "b", family: "f2", delayMs: 5 });
    const r = await run([a, b], { request: verify });
    expect(types(r)).toEqual(["a:hits", "b:hits"]);
    // `b` answered first: it ran beside `a` instead of after it.
    expect(r.winner?.id).toBe("b");
  });

  test("with a single family it runs the first backend alone", async () => {
    const a = fake({ id: "a", family: "f" });
    const a2 = fake({ id: "a2", family: "f" });
    const r = await run([a, a2], { request: verify });
    expect(types(r)).toEqual(["a:hits"]);
  });

  test("a backend without hits is replaced by one from another family", async () => {
    const a = fake({ id: "a", family: "f1" });
    const b = fake({ id: "b", family: "f2", outcome: { type: "empty" } });
    const c = fake({ id: "c", family: "f3" });
    const r = await run([a, b, c], { request: verify });
    expect(types(r)).toEqual(["a:hits", "b:empty", "c:hits"]);
  });

  test("the deadline cuts a slow second backend but keeps what arrived", async () => {
    const a = fake({ id: "a", family: "f1", delayMs: 5 });
    const b = fake({ id: "b", family: "f2", delayMs: 5000 });
    const r = await run([a, b], { request: verify, config: { hedgeMs: 40, callTimeoutMs: 60_000, deadlineMs: 600 } });
    expect(types(r)).toEqual(["a:hits", "b:aborted"]);
    expect(r.winner?.id).toBe("a");
  });
});

describe("ledger", () => {
  const NOW = Date.parse("2026-11-17T12:00:00Z");
  const fixed = { now: () => NOW };

  test("every call is recorded, an aborted one at full cost", async () => {
    const a = fake({ id: "a", delayMs: 300, budget: { type: "daily", limit: 100 }, cost: 2 });
    const b = fake({ id: "b", delayMs: 5 });
    await run([a, b]);
    const rows = ledger.summary(0);
    expect(rows).toEqual([
      { backend: "a", outcome: "aborted", calls: 1, cost: 2 },
      { backend: "b", outcome: "hits", calls: 1, cost: 1 },
    ]);
  });

  test("quota: until resumeAt, else per budget type", async () => {
    const quota = (resumeAt: number | null): Outcome => ({ type: "quota", resumeAt, detail: "" });
    const d = fake({ id: "d", budget: { type: "daily", limit: 1 }, outcome: quota(null) });
    const m = fake({ id: "m", budget: { type: "monthly", limit: 1 }, outcome: quota(null) });
    const u = fake({ id: "u", budget: { type: "unknown" }, outcome: quota(null) });
    const r = fake({ id: "r", budget: { type: "daily", limit: 1 }, outcome: quota(NOW + 12345) });
    await run([d, m, u, r], fixed);
    expect(ledger.cooldown("d", NOW)?.untilTs).toBe(Date.parse("2026-11-18T00:00:00Z"));
    expect(ledger.cooldown("m", NOW)?.untilTs).toBe(Date.parse("2026-12-01T00:00:00Z"));
    expect(ledger.cooldown("u", NOW)?.untilTs).toBe(NOW + 6 * 3_600_000);
    expect(ledger.cooldown("r", NOW)?.untilTs).toBe(NOW + 12345);
    expect(ledger.cooldown("d", NOW)?.reason).toBe("quota");
  });

  test("throttled: retryAfterMs, else 60 s", async () => {
    const a = fake({ id: "a", outcome: { type: "throttled", retryAfterMs: 9000, detail: "" } });
    const b = fake({ id: "b", outcome: { type: "throttled", retryAfterMs: null, detail: "" } });
    await run([a, b], fixed);
    expect(ledger.cooldown("a", NOW)?.untilTs).toBe(NOW + 9000);
    expect(ledger.cooldown("b", NOW)?.untilTs).toBe(NOW + 60_000);
  });

  test("failed: transient only on the third in a row (5 min), not transient at once (1 h)", async () => {
    const t = fake({ id: "t", outcome: { type: "failed", transient: true, detail: "" } });
    await run([t], fixed);
    await run([t], fixed);
    expect(ledger.cooldown("t", NOW)).toBeNull();
    await run([t], fixed);
    expect(ledger.cooldown("t", NOW)?.untilTs).toBe(NOW + 300_000);

    const p = fake({ id: "p", outcome: { type: "failed", transient: false, detail: "" } });
    await run([p], fixed);
    expect(ledger.cooldown("p", NOW)?.untilTs).toBe(NOW + 3_600_000);
  });

  test("hits and empty set no cooldown", async () => {
    await run([fake({ id: "e", outcome: { type: "empty" } }), fake({ id: "h" })], fixed);
    expect(ledger.cooldowns(0)).toEqual([]);
  });

  test("a success breaks the failure streak", async () => {
    const flaky = (outcome: Outcome) => fake({ id: "f", outcome });
    const fail: Outcome = { type: "failed", transient: true, detail: "" };
    await run([flaky(fail)], fixed);
    await run([flaky(fail)], fixed);
    await run([flaky(hits("f"))], fixed);
    await run([flaky(fail)], fixed);
    expect(ledger.cooldown("f", NOW)).toBeNull();
  });
});

describe("fault injection", () => {
  const NOW = Date.parse("2026-11-17T12:00:00Z");

  test("the named backend is not called; its outcome and cooldown are recorded at no cost", async () => {
    const you = fake({ id: "you", budget: { type: "daily", limit: 100 } });
    const par = fake({ id: "parallel" });
    const r = await run([you, par], { faults: new Map([["you", "quota"]]), now: () => NOW });
    expect(you.calls).toBe(0);
    expect(types(r)).toEqual(["you:quota", "parallel:hits"]);
    expect(ledger.cooldown("you", NOW)?.untilTs).toBe(Date.parse("2026-11-18T00:00:00Z"));
    expect(ledger.summary(0)).toContainEqual({ backend: "you", outcome: "quota", calls: 1, cost: 0 });
  });

  test("all four kinds", async () => {
    const kinds = ["quota", "throttled", "failed", "empty"] as const;
    for (const kind of kinds) {
      const x = fake({ id: kind });
      const r = await run([x], { faults: new Map([[kind, kind]]) });
      expect(r.attempts[0]!.outcome.type).toBe(kind);
      expect(x.calls).toBe(0);
    }
  });
});

describe("the site filter is enforced on what a backend returns", () => {
  test("a backend that answers off the asked site counts as empty and the next one is asked", async () => {
    const a = fake({ id: "a" });
    const b = fake({ id: "b" });
    const r = await run([a, b], { request: { ...REQUEST, site: "b.example.com" } });
    expect(types(r)).toEqual(["a:empty", "b:hits"]);
    expect(r.winner?.id).toBe("b");
  });

  test("off-site hits are dropped from a mixed answer; subdomains stay", () => {
    const mixed: Outcome = {
      type: "hits",
      hits: [
        { title: "on", url: "https://docs.example.com/1", snippet: "s", date: null, backend: "x" },
        { title: "off", url: "https://example.org/1", snippet: "s", date: null, backend: "x" },
      ],
    };
    expect(keepOnSite(mixed, "example.com")).toMatchObject({ type: "hits", hits: [{ title: "on" }] });
    expect(keepOnSite(mixed, null)).toBe(mixed);
    expect(keepOnSite(mixed, "nowhere.test")).toEqual({ type: "empty" });
  });
});

describe("adaptive hedging", () => {
  const ADAPTIVE: ExecConfig = { hedgeMs: null, callTimeoutMs: 5000, deadlineMs: 6000 };

  function history(id: string, latencyMs: number): void {
    for (let i = 0; i < 5; i++) {
      ledger.record({ ts: Date.now() - i, backend: id, outcome: "hits", latencyMs, cost: 0, queryHash: "h" });
    }
  }

  /** Ten calls that returned hits: eight at `fastMs` and two at `slowMs`, so the median is `fastMs` and the 90th percentile `slowMs`. */
  function tailHistory(id: string, fastMs: number, slowMs: number): void {
    for (let i = 0; i < 10; i++) {
      ledger.record({ ts: Date.now() - i, backend: id, outcome: "hits", latencyMs: i < 2 ? slowMs : fastMs, cost: 0, queryHash: "h" });
    }
  }

  /** Spend `spent` of a daily `limit` today. */
  function spend(id: string, spent: number): void {
    ledger.record({ ts: Date.now(), backend: id, outcome: "hits", latencyMs: 1, cost: spent, queryHash: "s" });
  }

  describe("the delay", () => {
    const median = (medianLatencyMs: number | null) => ({ medianLatencyMs, p90LatencyMs: null });
    const tail = (medianLatencyMs: number, p90LatencyMs: number) => ({ medianLatencyMs, p90LatencyMs });

    test("with too few samples for a percentile: 1.5 times the median", () => {
      expect(hedgeDelayMs(ADAPTIVE, median(1000))).toBe(1500);
      expect(hedgeDelayMs(ADAPTIVE, median(2000))).toBe(3000);
    });
    test("with a percentile: the 90th percentile itself, not a multiple of the median", () => {
      expect(hedgeDelayMs(ADAPTIVE, tail(500, 2400))).toBe(2400);
      expect(hedgeDelayMs(ADAPTIVE, tail(2000, 2400))).toBe(2400);
    });
    test("kept between 700 ms and 4 s", () => {
      expect(hedgeDelayMs(ADAPTIVE, median(100))).toBe(700);
      expect(hedgeDelayMs(ADAPTIVE, median(466))).toBe(700);
      expect(hedgeDelayMs(ADAPTIVE, median(5000))).toBe(4000);
      expect(hedgeDelayMs(ADAPTIVE, tail(300, 500))).toBe(700);
      expect(hedgeDelayMs(ADAPTIVE, tail(300, 9000))).toBe(4000);
    });
    test("1.5 s without history", () => {
      expect(hedgeDelayMs(ADAPTIVE, median(null))).toBe(1500);
    });
    test("a fixed value overrides everything", () => {
      expect(hedgeDelayMs({ ...ADAPTIVE, hedgeMs: 40 }, median(3000))).toBe(40);
      expect(hedgeDelayMs({ ...ADAPTIVE, hedgeMs: 40 }, tail(300, 3000))).toBe(40);
      expect(hedgeDelayMs({ ...ADAPTIVE, hedgeMs: 40 }, median(null))).toBe(40);
    });
  });

  describe("in execution", () => {
    test("with history the second backend starts after 1.5 times the first one's latency, not before", async () => {
      history("a", 400); // 600 -> clamped up to 700 ms
      const a = fake({ id: "a", delayMs: 4000 });
      const b = fake({ id: "b", delayMs: 5 });
      const t0 = performance.now();
      const r = await run([a, b], { config: ADAPTIVE });
      const took = performance.now() - t0;
      // Lower bound: a timer never fires early, so the wait cannot have been shorter than the clamp (700 ms, less a margin).
      // Upper bound: only far enough to show that the search did not wait for `a`'s 4 s.
      expect(took).toBeGreaterThanOrEqual(680);
      expect(took).toBeLessThan(3500);
      expect(types(r)).toEqual(["a:aborted", "b:hits"]);
      expect(r.attempts.map((x) => x.hedged)).toEqual([false, true]);
    });

    test("a backend with a tail in its history is given its 90th percentile, not 1.5 times its median", async () => {
      tailHistory("a", 300, 2000); // median 300 would hedge at 700 ms; the percentile waits 2 s
      const a = fake({ id: "a", delayMs: 1200 });
      const b = fake({ id: "b", delayMs: 5 });
      const r = await run([a, b], { config: ADAPTIVE });
      expect(r.winner?.id).toBe("a");
      expect(b.calls).toBe(0);
    });

    test("a call that outlasts its 90th percentile is hedged", async () => {
      tailHistory("a", 100, 800); // 800 ms
      const a = fake({ id: "a", delayMs: 4000 });
      const b = fake({ id: "b", delayMs: 5 });
      const t0 = performance.now();
      const r = await run([a, b], { config: ADAPTIVE });
      expect(performance.now() - t0).toBeGreaterThanOrEqual(780);
      expect(types(r)).toEqual(["a:aborted", "b:hits"]);
    });

    test("a slow first backend with a long history is given 1.5 times its latency", async () => {
      history("a", 900); // 1350 ms
      const a = fake({ id: "a", delayMs: 1200 });
      const b = fake({ id: "b", delayMs: 5 });
      const r = await run([a, b], { config: ADAPTIVE });
      expect(r.winner?.id).toBe("a");
      expect(b.calls).toBe(0);
    });

    test("without history the delay is 1.5 s", async () => {
      const a = fake({ id: "a", delayMs: 1300 });
      const b = fake({ id: "b", delayMs: 5 });
      const r = await run([a, b], { config: ADAPTIVE });
      expect(r.winner?.id).toBe("a");
      expect(b.calls).toBe(0);
    });

    test("the delay follows the backend that was started last", async () => {
      history("b", 2000); // 3000 ms for b
      const a = fake({ id: "a", outcome: { type: "empty" } }); // ends at once, so b starts as failover
      const b = fake({ id: "b", delayMs: 1600 }); // 1.5 s without history would have hedged c by now
      const c = fake({ id: "c", delayMs: 5 });
      const r = await run([a, b, c], { config: ADAPTIVE });
      expect(r.winner?.id).toBe("b");
      expect(c.calls).toBe(0);
    });

    test("the fixed value replaces the adaptive delay", async () => {
      history("a", 3000);
      const a = fake({ id: "a", delayMs: 300 });
      const b = fake({ id: "b", delayMs: 5 });
      const r = await run([a, b], { config: { ...ADAPTIVE, hedgeMs: 30 } });
      expect(r.winner?.id).toBe("b");
      expect(r.attempts[1]!.hedged).toBe(true);
    });

    test("failover is not a hedge", async () => {
      const a = fake({ id: "a", outcome: { type: "empty" } });
      const b = fake({ id: "b" });
      const r = await run([a, b], { config: ADAPTIVE });
      expect(r.attempts.map((x) => x.hedged)).toEqual([false, false]);
    });
  });

  describe("allowance", () => {
    const daily = { type: "daily", limit: 100 } as const;

    test("a metered backend with under 20% left is not started as a hedge; the next one is", async () => {
      spend("low", 81); // 19% left
      const a = fake({ id: "a", delayMs: 200 });
      const low = fake({ id: "low", budget: daily, delayMs: 5 });
      const c = fake({ id: "c", delayMs: 5 });
      const r = await run([a, low, c], { config: { ...ADAPTIVE, hedgeMs: 30 } });
      expect(low.calls).toBe(0);
      expect(r.winner?.id).toBe("c");
      expect(types(r)).toEqual(["a:aborted", "c:hits"]);
    });

    test("with exactly 20% left it still hedges", async () => {
      spend("edge", 80);
      const a = fake({ id: "a", delayMs: 200 });
      const edge = fake({ id: "edge", budget: daily, delayMs: 5 });
      const r = await run([a, edge], { config: { ...ADAPTIVE, hedgeMs: 30 } });
      expect(r.winner?.id).toBe("edge");
    });

    test("when only a low-budget backend is left no hedge starts, and the slow first one is awaited", async () => {
      spend("low", 90);
      const a = fake({ id: "a", delayMs: 150 });
      const low = fake({ id: "low", budget: daily });
      const r = await run([a, low], { config: { ...ADAPTIVE, hedgeMs: 30 } });
      expect(r.winner?.id).toBe("a");
      expect(low.calls).toBe(0);
    });

    test("it is still used as failover when the calls before it end without hits", async () => {
      spend("low", 95);
      const a = fake({ id: "a", outcome: { type: "failed", transient: true, detail: "x" } });
      const low = fake({ id: "low", budget: daily });
      const r = await run([a, low], { config: ADAPTIVE });
      expect(types(r)).toEqual(["a:failed", "low:hits"]);
      expect(r.attempts[1]!.hedged).toBe(false);
    });

    test("monthly backends follow the same limit; unmetered and unknown ones are never held back", async () => {
      spend("m", 990);
      const a = fake({ id: "a", delayMs: 200 });
      const m = fake({ id: "m", budget: { type: "monthly", limit: 1000 }, delayMs: 5 });
      const unk = fake({ id: "unk", budget: { type: "unknown" }, delayMs: 5 });
      const r = await run([a, m, unk], { config: { ...ADAPTIVE, hedgeMs: 30 } });
      expect(m.calls).toBe(0);
      expect(r.winner?.id).toBe("unk");

      const a2 = fake({ id: "a2", delayMs: 200 });
      const free = fake({ id: "free", delayMs: 5 });
      expect((await run([a2, free], { config: { ...ADAPTIVE, hedgeMs: 30 } })).winner?.id).toBe("free");
    });

    test("a backend the snapshot does not know counts as unspent: one call a day left is still worth a hedge", async () => {
      // The snapshot is empty when the ledger cannot be read (`snapshotOrEmpty`).
      const a = fake({ id: "a", delayMs: 60_000 });
      const one = fake({ id: "one", budget: { type: "daily", limit: 1 }, delayMs: 5 });
      const r = await run([a, one], { config: { ...ADAPTIVE, hedgeMs: 30 }, snapshot: {} });
      expect(types(r)).toEqual(["a:aborted", "one:hits"]);
      expect(r.attempts.map((x) => x.hedged)).toEqual([false, true]);
    });
  });
});

// Nothing a backend does can end the process or leave the search hanging (SPEC "Execution"). Each case here made the
// search hang for good before: the rejection came out of a continuation nobody was waiting on.
describe("a faulty backend never breaks the search", () => {
  /** Runs `body` with process-level listeners attached and returns what escaped them: it must stay empty. */
  async function guarded<T>(body: () => Promise<T>): Promise<{ value: T; escaped: unknown[] }> {
    const escaped: unknown[] = [];
    const onEscape = (error: unknown) => void escaped.push(error);
    process.on("unhandledRejection", onEscape);
    process.on("uncaughtException", onEscape);
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const value = await body();
      await Bun.sleep(20); // a rejection nobody handles is reported on a later tick
      return { value, escaped };
    } finally {
      log.mockRestore();
      process.off("unhandledRejection", onEscape);
      process.off("uncaughtException", onEscape);
    }
  }

  const failedTransient = { type: "failed", transient: true };
  // `search` takes the snapshot with `snapshotOrEmpty`: a backend whose budget cannot be read makes it fail, and the search goes on with none.
  const NO_SNAPSHOT = { snapshot: {} };

  function costThrows(id: string): FakeBackend {
    const b = fake({ id });
    b.costOf = () => {
      throw new Error("price table missing");
    };
    return b;
  }

  function budgetThrows(id: string): FakeBackend {
    const b = fake({ id });
    Object.defineProperty(b, "budget", {
      get(): Backend["budget"] {
        throw new Error("budget unreadable");
      },
    });
    return b;
  }

  test("a costOf that throws: the backend is not called, is listed as failed at cost 0, and the next one answers", async () => {
    const a = costThrows("a");
    const b = fake({ id: "b" });
    const { value: r, escaped } = await guarded(() => run([a, b], NO_SNAPSHOT));
    expect(types(r)).toEqual(["a:failed", "b:hits"]);
    expect(r.attempts[0]!.outcome).toMatchObject({ ...failedTransient, detail: expect.stringContaining("could not be priced") });
    expect(a.calls).toBe(0);
    expect(r.winner?.id).toBe("b");
    expect(ledger.summary(0)).toContainEqual({ backend: "a", outcome: "failed", calls: 1, cost: 0 });
    expect(escaped).toEqual([]);
  });

  test("a budget getter that throws: the same, also when the backend is only reached as failover", async () => {
    const first = fake({ id: "first", outcome: { type: "empty" } });
    const a = budgetThrows("a");
    const c = fake({ id: "c" });
    const { value: r, escaped } = await guarded(() => run([first, a, c], NO_SNAPSHOT));
    expect(types(r)).toEqual(["first:empty", "a:failed", "c:hits"]);
    expect(r.attempts[1]!.outcome).toMatchObject({ ...failedTransient, detail: expect.stringContaining("could not be priced") });
    expect(a.calls).toBe(0);
    expect(r.winner?.id).toBe("c");
    expect(ledger.summary(0)).toContainEqual({ backend: "a", outcome: "failed", calls: 1, cost: 0 });
    expect(escaped).toEqual([]);
  });

  test("a budget getter that throws on the first backend of the plan: it is skipped over, not called", async () => {
    const a = budgetThrows("a");
    const b = fake({ id: "b" });
    const { value: r, escaped } = await guarded(() => run([a, b], NO_SNAPSHOT));
    expect(types(r)).toEqual(["a:failed", "b:hits"]);
    expect(a.calls).toBe(0);
    expect(escaped).toEqual([]);
  });

  test("in verify mode an unpriceable backend is replaced by one from another family", async () => {
    const a = budgetThrows("a");
    const b = fake({ id: "b", family: "f2" });
    const c = fake({ id: "c", family: "f3" });
    const { value: r, escaped } = await guarded(() => run([a, b, c], { request: { ...REQUEST, need: "verify" }, ...NO_SNAPSHOT }));
    expect(types(r)).toEqual(["a:failed", "b:hits", "c:hits"]);
    expect(a.calls).toBe(0);
    expect(escaped).toEqual([]);
  });

  test("budget and costOf are read once per backend, however often the executor needs them", async () => {
    const counted = (id: string, over: { delayMs?: number } = {}) => {
      const reads = { budget: 0, costOf: 0 };
      const b = fake({ id, delayMs: over.delayMs });
      const budget = b.budget;
      Object.defineProperty(b, "budget", {
        get(): Backend["budget"] {
          reads.budget++;
          return budget;
        },
      });
      b.costOf = () => {
        reads.costOf++;
        return 1;
      };
      return { b, reads };
    };
    // `slow` is hedged by `quick`; `idle` is only ever looked at when the hedge is chosen; `slow` is settled (aborted) and recorded.
    const slow = counted("slow", { delayMs: 60_000 });
    const quick = counted("quick", { delayMs: 5 });
    const idle = counted("idle");
    const { value: r } = await guarded(() => run([slow.b, quick.b, idle.b], { ...NO_SNAPSHOT, config: { ...CONFIG, hedgeMs: 20 } }));
    expect(types(r)).toEqual(["slow:aborted", "quick:hits"]);
    expect(slow.reads).toEqual({ budget: 1, costOf: 1 });
    expect(quick.reads).toEqual({ budget: 1, costOf: 1 });
    expect(idle.reads.budget).toBeLessThanOrEqual(1);
    expect(idle.reads.costOf).toBeLessThanOrEqual(1);
  });

  test("an answer that cannot be settled (hits that are not a list) becomes a transient failure and the search goes on", async () => {
    const a = fake({ id: "a" });
    a.search = async () => ({ type: "hits" }) as unknown as Outcome;
    const b = fake({ id: "b" });
    const { value: r, escaped } = await guarded(() => run([a, b]));
    expect(types(r)).toEqual(["a:failed", "b:hits"]);
    expect(r.attempts[0]!.outcome).toMatchObject({ ...failedTransient, detail: expect.stringContaining("settling the call threw") });
    expect(r.winner?.id).toBe("b");
    expect(escaped).toEqual([]);
  });

  test("an answer that cannot be settled is in the ledger once, as the failure it was reported as, and leaves no latency sample", async () => {
    const a = fake({ id: "a" });
    a.search = async () => ({ type: "hits" }) as unknown as Outcome;
    const b = fake({ id: "b" });
    const { value: r } = await guarded(() => run([a, b]));
    expect(types(r)).toEqual(["a:failed", "b:hits"]);
    expect(ledger.summary(0)).toEqual([
      { backend: "a", outcome: "failed", calls: 1, cost: 1 },
      { backend: "b", outcome: "hits", calls: 1, cost: 1 },
    ]);
    expect(ledger.latency("a")).toEqual({ medianLatencyMs: null, p90LatencyMs: null });
    expect(ledger.latency("b").medianLatencyMs).not.toBeNull();
  });

  test("a clock that throws while a call is accounted: the same, and the next call is made", async () => {
    // Clock reads per call: one at the start, one for the latency, one for the ledger row. The third one throws, once.
    let reads = 0;
    const now = () => {
      if (++reads === 3) throw new Error("clock failed");
      return Date.now();
    };
    const a = fake({ id: "a" });
    const b = fake({ id: "b" });
    const { value: r, escaped } = await guarded(() => run([a, b], { now, ...NO_SNAPSHOT }));
    expect(types(r)).toEqual(["a:failed", "b:hits"]);
    expect(r.attempts[0]!.outcome).toMatchObject({ ...failedTransient, detail: expect.stringContaining("settling the call threw") });
    expect(escaped).toEqual([]);
    expect(ledger.summary(0).map((x) => `${x.backend}:${x.outcome}:${x.calls}`)).toEqual(["a:failed:1", "b:hits:1"]);
  });

  test("a clock that always throws cannot hang the search or reach the process", async () => {
    const now = () => {
      throw new Error("clock failed");
    };
    const { value: r, escaped } = await guarded(() => run([fake({ id: "a" })], { now, ...NO_SNAPSHOT }));
    expect(r.winner).toBeNull();
    expect(escaped).toEqual([]);
  });

  test("a backend that rejects after its abort signal fired (call timeout): failed, and the next one answers", async () => {
    const a = fake({ id: "a" });
    a.search = (_req, signal) =>
      new Promise<Outcome>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("socket closed after abort")));
      });
    const b = fake({ id: "b", delayMs: 5 });
    const { value: r, escaped } = await guarded(() => run([a, b], { config: { hedgeMs: 60_000, callTimeoutMs: 40, deadlineMs: 60_000 } }));
    expect(types(r)).toEqual(["a:failed", "b:hits"]);
    expect(r.attempts[0]!.outcome).toMatchObject({ ...failedTransient, detail: "call timed out" });
    expect(escaped).toEqual([]);
  });

  test("a backend that rejects after it lost the race (stopped by the winner): aborted, nothing escapes", async () => {
    const a = fake({ id: "a" });
    a.search = (_req, signal) =>
      new Promise<Outcome>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("socket closed after abort")));
      });
    const b = fake({ id: "b", delayMs: 5 });
    const { value: r, escaped } = await guarded(() => run([a, b], { config: { ...CONFIG, hedgeMs: 20 } }));
    expect(types(r)).toEqual(["a:aborted", "b:hits"]);
    expect(r.winner?.id).toBe("b");
    expect(escaped).toEqual([]);
  });
});
