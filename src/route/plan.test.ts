import { describe, expect, test } from "bun:test";
import type { BackendState, LedgerSnapshot } from "../ledger/store.ts";
import { classification, fake, REQUEST } from "./fakes.ts";
import { plan } from "./plan.ts";

const NOW = Date.parse("2026-11-17T12:00:00Z");
const state = (over: Partial<BackendState> = {}): BackendState => ({
  cooldown: null,
  spentInWindow: 0,
  spentToday: 0,
  medianLatencyMs: null,
  p90LatencyMs: null,
  recentCalls: 0,
  recentMisses: 0,
  ...over,
});
const ids = (p: ReturnType<typeof plan>) => p.order.map((b) => b.id);
const reasons = (p: ReturnType<typeof plan>) => Object.fromEntries(p.skipped.map((s) => [s.backend, s.reason]));

describe("exclusion", () => {
  test("disabled, cooldown and used-up budget are skipped with a reason", () => {
    const a = fake({ id: "a", enabled: false });
    const b = fake({ id: "b" });
    const c = fake({ id: "c", budget: { type: "daily", limit: 10 } });
    const d = fake({ id: "d" });
    const snap: LedgerSnapshot = {
      b: state({ cooldown: { backend: "b", untilTs: NOW + 1, reason: "quota" } }),
      c: state({ spentInWindow: 10 }),
    };
    const p = plan(classification(), REQUEST, [a, b, c, d], snap, NOW);
    expect(ids(p)).toEqual(["d"]);
    expect(reasons(p)).toEqual({ a: "disabled", b: "cooldown", c: "budget" });
  });

  test("an expired cooldown does not exclude", () => {
    const b = fake({ id: "b" });
    const p = plan(classification(), REQUEST, [b], { b: state({ cooldown: { backend: "b", untilTs: NOW, reason: "quota" } }) }, NOW);
    expect(ids(p)).toEqual(["b"]);
  });

  test("budget with less left than the cost is excluded", () => {
    const c = fake({ id: "c", budget: { type: "daily", limit: 10 }, cost: 3 });
    expect(ids(plan(classification(), REQUEST, [c], { c: state({ spentInWindow: 8 }) }, NOW))).toEqual([]);
    expect(ids(plan(classification(), REQUEST, [c], { c: state({ spentInWindow: 7 }) }, NOW))).toEqual(["c"]);
  });

  test("a specialist-only backend is unfit for other kinds", () => {
    const hn = fake({ id: "hn", general: false, specialties: ["discussion"] });
    const g = fake({ id: "g" });
    const p = plan(classification({ kind: "paper" }), REQUEST, [hn, g], {}, NOW);
    expect(ids(p)).toEqual(["g"]);
    expect(reasons(p)).toEqual({ hn: "unfit" });
  });
});

describe("fit", () => {
  const narrow = () => fake({ id: "narrow", general: false, specialties: ["code"], fit: (req) => req.query.includes("library") });

  test("a specialist whose fit holds comes first; one whose fit fails is skipped as unfit", () => {
    const g = fake({ id: "g" });
    const yes = plan(classification({ kind: "code" }), { ...REQUEST, query: "go library for retries" }, [g, narrow()], {}, NOW);
    expect(ids(yes)).toEqual(["narrow", "g"]);
    const no = plan(classification({ kind: "code" }), { ...REQUEST, query: "how to write a for loop" }, [g, narrow()], {}, NOW);
    expect(ids(no)).toEqual(["g"]);
    expect(reasons(no)).toEqual({ narrow: "unfit" });
  });

  test("fit reads the classification: a specialist for Chinese queries of every kind", () => {
    const zh = fake({ id: "zh", general: false, specialties: ["docs", "news", "other"], fit: (_req, c) => c.chinese });
    const g = fake({ id: "g" });
    expect(ids(plan(classification({ kind: "news", chinese: true }), REQUEST, [g, zh], {}, NOW))).toEqual(["zh", "g"]);
    expect(ids(plan(classification({ kind: "news", chinese: false }), REQUEST, [g, zh], {}, NOW))).toEqual(["g"]);
  });

  test("fit is not asked for a kind outside the specialties, and a fit that throws skips the backend as disabled", () => {
    let asked = 0;
    const counted = fake({ id: "counted", general: false, specialties: ["code"], fit: () => ++asked > 0 });
    plan(classification({ kind: "paper" }), REQUEST, [counted], {}, NOW);
    expect(asked).toBe(0);
    const throwing = fake({ id: "bad", general: false, specialties: ["code"], fit: () => { throw new Error("fit bug"); } });
    const p = plan(classification({ kind: "code" }), REQUEST, [throwing, fake({ id: "g" })], {}, NOW);
    expect(ids(p)).toEqual(["g"]);
    expect(p.skipped).toEqual([{ backend: "bad", reason: "disabled", quotaRelated: false, position: 0 }]);
  });
});

describe("order", () => {
  test("specialists for the kind come first, then general ones", () => {
    const g = fake({ id: "g" });
    const s = fake({ id: "s", general: false, specialties: ["paper"] });
    const s2 = fake({ id: "s2", specialties: ["paper"], budget: { type: "monthly", limit: 100 } });
    const p = plan(classification({ kind: "paper" }), REQUEST, [g, s2, s], {}, NOW);
    expect(ids(p)).toEqual(["s", "s2", "g"]);
  });

  test("budget type: unmetered, daily, unknown, monthly", () => {
    const m = fake({ id: "m", budget: { type: "monthly", limit: 100 } });
    const u = fake({ id: "u", budget: { type: "unknown" } });
    const d = fake({ id: "d", budget: { type: "daily", limit: 100 } });
    const n = fake({ id: "n", budget: { type: "unmetered" } });
    expect(ids(plan(classification(), REQUEST, [m, u, d, n], {}, NOW))).toEqual(["n", "d", "u", "m"]);
  });

  test("ties go to the larger share left, then lower latency, then registry order", () => {
    const a = fake({ id: "a", budget: { type: "daily", limit: 100 } });
    const b = fake({ id: "b", budget: { type: "daily", limit: 100 } });
    const c = fake({ id: "c" });
    const d = fake({ id: "d" });
    const e = fake({ id: "e" });
    const snap: LedgerSnapshot = {
      a: state({ spentInWindow: 50 }),
      b: state({ spentInWindow: 10 }),
      c: state({ medianLatencyMs: 900 }),
      d: state({ medianLatencyMs: 300 }),
    };
    expect(ids(plan(classification(), REQUEST, [a, b], snap, NOW))).toEqual(["b", "a"]);
    expect(ids(plan(classification(), REQUEST, [c, d, e], snap, NOW))).toEqual(["d", "c", "e"]);
  });

  test("speed comes before budget type: a fast metered backend is ahead of a slow unmetered one", () => {
    const slow = fake({ id: "slow" });
    const fast = fake({ id: "fast", budget: { type: "monthly", limit: 5000 } });
    const snap: LedgerSnapshot = { slow: state({ medianLatencyMs: 2600 }), fast: state({ medianLatencyMs: 700 }) };
    expect(ids(plan(classification(), REQUEST, [slow, fast], snap, NOW))).toEqual(["fast", "slow"]);
  });

  test("a backend without samples counts as 1.5 s: behind a faster one, ahead of a slower one", () => {
    const quick = fake({ id: "quick", budget: { type: "monthly", limit: 5000 } });
    const fresh = fake({ id: "fresh", budget: { type: "monthly", limit: 5000 } });
    const slow = fake({ id: "slow" });
    const snap: LedgerSnapshot = { quick: state({ medianLatencyMs: 900 }), slow: state({ medianLatencyMs: 2600 }) };
    expect(ids(plan(classification(), REQUEST, [slow, fresh, quick], snap, NOW))).toEqual(["quick", "fresh", "slow"]);
  });

  test("latencies within a quarter second are the same speed: budget type decides", () => {
    const n = fake({ id: "n" });
    const m = fake({ id: "m", budget: { type: "monthly", limit: 5000 } });
    const snap: LedgerSnapshot = { n: state({ medianLatencyMs: 1010 }), m: state({ medianLatencyMs: 960 }) };
    expect(ids(plan(classification(), REQUEST, [m, n], snap, NOW))).toEqual(["n", "m"]);
  });

  test("a metered backend with under 20% left goes behind the others, however fast it is", () => {
    const low = fake({ id: "low", budget: { type: "daily", limit: 100 } });
    const slow = fake({ id: "slow" });
    const snap: LedgerSnapshot = { low: state({ spentInWindow: 85, medianLatencyMs: 400 }), slow: state({ medianLatencyMs: 2600 }) };
    expect(ids(plan(classification(), REQUEST, [low, slow], snap, NOW))).toEqual(["slow", "low"]);
    const healthy: LedgerSnapshot = { low: state({ spentInWindow: 50, medianLatencyMs: 400 }), slow: state({ medianLatencyMs: 2600 }) };
    expect(ids(plan(classification(), REQUEST, [low, slow], healthy, NOW))).toEqual(["low", "slow"]);
  });

  test("quality breaks ties in speed: higher first, none last, and it comes before budget type", () => {
    const low = fake({ id: "low", quality: 66 });
    const none = fake({ id: "none" });
    const high = fake({ id: "high", quality: 79, budget: { type: "monthly", limit: 100 } });
    const mid = fake({ id: "mid", quality: 73, budget: { type: "daily", limit: 100 } });
    expect(ids(plan(classification(), REQUEST, [none, low, mid, high], {}, NOW))).toEqual(["high", "mid", "low", "none"]);
  });

  test("equal quality falls through to budget type and registry order", () => {
    const a = fake({ id: "a", quality: 70, budget: { type: "monthly", limit: 100 } });
    const b = fake({ id: "b", quality: 70 });
    const c = fake({ id: "c", quality: 70 });
    expect(ids(plan(classification(), REQUEST, [a, b, c], {}, NOW))).toEqual(["b", "c", "a"]);
  });

  test("speed still comes before quality: a clearly faster backend is ahead of a better one", () => {
    const fast = fake({ id: "fast", quality: 66 });
    const best = fake({ id: "best", quality: 79 });
    const snap: LedgerSnapshot = { fast: state({ medianLatencyMs: 600 }), best: state({ medianLatencyMs: 1500 }) };
    expect(ids(plan(classification(), REQUEST, [best, fast], snap, NOW))).toEqual(["fast", "best"]);
    const same: LedgerSnapshot = { fast: state({ medianLatencyMs: 1400 }), best: state({ medianLatencyMs: 1500 }) };
    expect(ids(plan(classification(), REQUEST, [fast, best], same, NOW))).toEqual(["best", "fast"]);
  });

  test("saving allowance still comes before quality, and groups stay separate", () => {
    const low = fake({ id: "low", quality: 79, budget: { type: "daily", limit: 100 } });
    const plain = fake({ id: "plain", quality: 66 });
    expect(ids(plan(classification(), REQUEST, [low, plain], { low: state({ spentInWindow: 85 }) }, NOW))).toEqual(["plain", "low"]);
    const spec = fake({ id: "spec", general: false, specialties: ["paper"] });
    const best = fake({ id: "best", quality: 79 });
    expect(ids(plan(classification({ kind: "paper" }), REQUEST, [best, spec], {}, NOW))).toEqual(["spec", "best"]);
  });

  test("the default pair: you (daily) ahead of parallel (unknown)", () => {
    const you = fake({ id: "you", budget: { type: "daily", limit: 100 } });
    const par = fake({ id: "parallel", budget: { type: "unknown" } });
    expect(ids(plan(classification(), REQUEST, [par, you], {}, NOW))).toEqual(["you", "parallel"]);
  });
});

describe("paid backends", () => {
  const PAID = { type: "paid", usdPerCall: 0.00075 } as const;

  test("a paid backend is last of all, ahead of nothing, even when it is the specialist", () => {
    const paid = fake({ id: "paid", budget: PAID, specialties: ["paper"] });
    const monthly = fake({ id: "m", budget: { type: "monthly", limit: 100 } });
    const unknown = fake({ id: "u", budget: { type: "unknown" } });
    const spec = fake({ id: "s", general: false, specialties: ["paper"], budget: { type: "monthly", limit: 100 } });
    expect(ids(plan(classification({ kind: "paper" }), REQUEST, [paid, monthly, unknown, spec], {}, NOW))).toEqual(["s", "u", "m", "paid"]);
    expect(ids(plan(classification(), REQUEST, [paid, monthly], {}, NOW))).toEqual(["m", "paid"]);
  });

  test("with allowPaid false it is not in the plan and is listed as skipped", () => {
    const paid = fake({ id: "paid", budget: PAID });
    const free = fake({ id: "free" });
    const p = plan(classification(), REQUEST, [paid, free], {}, NOW, false);
    expect(ids(p)).toEqual(["free"]);
    expect(reasons(p)).toEqual({ paid: "disabled" });
    expect(ids(plan(classification(), REQUEST, [paid, free], {}, NOW, true))).toEqual(["free", "paid"]);
  });

  test("a paid backend has no budget to run out of, only a cooldown or a missing key", () => {
    const paid = fake({ id: "paid", budget: PAID, cost: 0.00075 });
    expect(ids(plan(classification(), REQUEST, [paid], { paid: state({ spentInWindow: 999 }) }, NOW))).toEqual(["paid"]);
    const p = plan(classification(), REQUEST, [paid], { paid: state({ cooldown: { backend: "paid", untilTs: NOW + 1, reason: "failed-permanent" } }) }, NOW);
    expect(reasons(p)).toEqual({ paid: "cooldown" });
  });
});

describe("pacing", () => {
  const m = fake({ id: "m", budget: { type: "monthly", limit: 300 } });
  const m2 = fake({ id: "m2", budget: { type: "monthly", limit: 300 } });

  test("a monthly backend that spent today's share moves behind the others of its group", () => {
    const now = Date.parse("2026-11-11T08:00:00Z"); // 20 days left: 15 a day
    const snap: LedgerSnapshot = { m: state({ spentInWindow: 15, spentToday: 15 }), m2: state({ spentInWindow: 20, spentToday: 2 }) };
    expect(ids(plan(classification(), REQUEST, [m, m2], snap, now))).toEqual(["m2", "m"]);
  });

  test("pacing never excludes", () => {
    const now = Date.parse("2026-11-11T08:00:00Z");
    const snap: LedgerSnapshot = { m: state({ spentInWindow: 15, spentToday: 15 }) };
    expect(ids(plan(classification(), REQUEST, [m], snap, now))).toEqual(["m"]);
  });

  test("a paced-out monthly backend still ranks behind unmetered ones and ahead of nothing it was behind", () => {
    const n = fake({ id: "n" });
    const now = Date.parse("2026-11-11T08:00:00Z");
    const snap: LedgerSnapshot = { m: state({ spentInWindow: 15, spentToday: 15 }) };
    expect(ids(plan(classification(), REQUEST, [m, n], snap, now))).toEqual(["n", "m"]);
  });
});

describe("exact queries", () => {
  const semantic = fake({ id: "sem", semanticOnly: true });
  const keyword = fake({ id: "kw", budget: { type: "monthly", limit: 100 } });

  test("semantic-only backends are skipped while a keyword backend is available", () => {
    const p = plan(classification({ exact: true }), REQUEST, [semantic, keyword], {}, NOW);
    expect(ids(p)).toEqual(["kw"]);
    expect(reasons(p)).toEqual({ sem: "unfit" });
  });

  test("they are kept when no keyword backend can run", () => {
    const snap: LedgerSnapshot = { kw: state({ cooldown: { backend: "kw", untilTs: NOW + 5, reason: "failed" } }) };
    const p = plan(classification({ exact: true }), REQUEST, [semantic, keyword], snap, NOW);
    expect(ids(p)).toEqual(["sem"]);
  });

  test("a non-exact query uses them normally", () => {
    expect(ids(plan(classification(), REQUEST, [semantic, keyword], {}, NOW))).toEqual(["sem", "kw"]);
  });
});

describe("skipped metadata", () => {
  test("quota-related flag and rank position", () => {
    const you = fake({ id: "you", budget: { type: "daily", limit: 100 } });
    const par = fake({ id: "parallel", budget: { type: "unknown" } });
    const snap: LedgerSnapshot = { you: state({ cooldown: { backend: "you", untilTs: NOW + 5, reason: "quota" } }) };
    const p = plan(classification(), REQUEST, [you, par], snap, NOW);
    expect(p.skipped).toEqual([{ backend: "you", reason: "cooldown", quotaRelated: true, position: 0 }]);
    const failed: LedgerSnapshot = { you: state({ cooldown: { backend: "you", untilTs: NOW + 5, reason: "failed" } }) };
    expect(plan(classification(), REQUEST, [you, par], failed, NOW).skipped[0]?.quotaRelated).toBe(false);
  });

  test("position counts the usable backends ranked before it", () => {
    const a = fake({ id: "a" });
    const b = fake({ id: "b", budget: { type: "daily", limit: 5 } });
    const c = fake({ id: "c", budget: { type: "unknown" } });
    const snap: LedgerSnapshot = { b: state({ spentInWindow: 5 }) };
    const p = plan(classification(), REQUEST, [a, b, c], snap, NOW);
    expect(ids(p)).toEqual(["a", "c"]);
    expect(p.skipped).toEqual([{ backend: "b", reason: "budget", quotaRelated: true, position: 1 }]);
  });
});

describe("a backend whose own getters throw", () => {
  const boom = (): never => {
    throw new Error("backend bug");
  };
  const throwing = {
    enabled: (id: string) => ({ ...fake({ id }), enabled: boom }),
    costOf: (id: string) => ({ ...fake({ id, budget: { type: "daily", limit: 10 } }), costOf: boom }),
    budget: (id: string) => Object.defineProperty({ ...fake({ id }) }, "budget", { get: boom }),
    specialties: (id: string) => Object.defineProperty({ ...fake({ id }) }, "specialties", { get: boom }),
  };

  for (const [getter, make] of Object.entries(throwing)) {
    test(`${getter} throwing: that backend is skipped as disabled and the plan goes on`, () => {
      const bad = make("bad");
      const good = fake({ id: "good" });
      const other = fake({ id: "other" });
      const p = plan(classification(), REQUEST, [good, bad, other], {}, NOW);
      expect(ids(p)).toEqual(["good", "other"]);
      expect(p.skipped).toEqual([{ backend: "bad", reason: "disabled", quotaRelated: false, position: 0 }]);
    });
  }

  test("the budget getter is read once per backend, so a getter that throws later cannot break the sort", () => {
    let reads = 0;
    const flaky = Object.defineProperty({ ...fake({ id: "flaky" }) }, "budget", {
      get() {
        reads++;
        if (reads > 1) throw new Error("second read");
        return { type: "unmetered" };
      },
    });
    const good = fake({ id: "good" });
    const p = plan(classification(), REQUEST, [flaky, good], {}, NOW);
    expect(ids(p)).toEqual(["flaky", "good"]);
    expect(reads).toBe(1);
  });

  test("when every backend throws the plan is empty and lists them all", () => {
    const p = plan(classification(), REQUEST, [throwing.enabled("a"), throwing.budget("b")], {}, NOW);
    expect(ids(p)).toEqual([]);
    expect(reasons(p)).toEqual({ a: "disabled", b: "disabled" });
  });
});
