import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { DecisionEngine, GateVerdict, PreDecision } from "../decision/engine.ts";
import { Ledger } from "../ledger/store.ts";
import type { Hit, Outcome } from "../outcome.ts";
import { fake, hit, hits, REQUEST } from "./fakes.ts";
import { search, type SearchDeps } from "./search.ts";

const CONFIG = { hedgeMs: 40, callTimeoutMs: 1000, deadlineMs: 2000 };
let ledger: Ledger;
beforeEach(() => {
  ledger = new Ledger(":memory:");
});

function deps(backends: SearchDeps["backends"], over: Partial<SearchDeps> = {}): SearchDeps {
  return { backends, ledger, faults: new Map(), config: CONFIG, ...over };
}

describe("paid backends in a search", () => {
  const paid = () => fake({ id: "deepseek", budget: { type: "paid", usdPerCall: 0.00075 }, cost: 0.00075 });

  test("all free backends on quota: the paid one answers, and the ledger holds its price", async () => {
    const you = fake({ id: "you", budget: { type: "daily", limit: 100 } });
    const par = fake({ id: "parallel", budget: { type: "unknown" } });
    const ds = paid();
    const r = await search(REQUEST, deps([ds, par, you], { faults: new Map([["you", "quota"], ["parallel", "quota"]]) }));
    expect(r.verdict).toBe("answered");
    expect(r.coverage.asked.map((a) => `${a.backend}:${a.outcome}:${a.hedged}`)).toEqual(["you:quota:false", "parallel:quota:false", "deepseek:hits:false"]);
    expect(ledger.summary(0)).toContainEqual({ backend: "deepseek", outcome: "hits", calls: 1, cost: 0.00075 });
  });

  test("allowPaid false: it is not asked and is listed as skipped", async () => {
    const you = fake({ id: "you", budget: { type: "daily", limit: 100 } });
    const ds = paid();
    const r = await search(REQUEST, deps([you, ds], { faults: new Map([["you", "quota"]]), allowPaid: false }));
    expect(r.verdict).toBe("not_found_in_asked");
    expect(ds.calls).toBe(0);
    expect(r.coverage.asked.map((a) => a.backend)).toEqual(["you"]);
    expect(r.coverage.skipped).toEqual([{ backend: "deepseek", reason: "disabled" }]);
  });
});

describe("search", () => {
  test("answered: hits, classification, coverage and the always-on snippet warning", async () => {
    const you = fake({ id: "you", budget: { type: "daily", limit: 100 } });
    const r = await search({ ...REQUEST, query: "hedged requests tail latency" }, deps([you]));
    expect(r.verdict).toBe("answered");
    expect(r.hits).toHaveLength(2);
    expect(r.classification).toEqual({ kind: "other", exact: false, recencyDays: null, chinese: false });
    expect(r.coverage.asked).toEqual([{ backend: "you", outcome: "hits", latencyMs: expect.any(Number), hitCount: 2, hedged: false }]);
    expect(r.coverage.skipped).toEqual([]);
    expect(r.warnings).toEqual(["snippet_only"]);
    expect(r.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  test("exhaustion drill: the first backend on quota, the second answers, quota_degraded", async () => {
    const you = fake({ id: "you", budget: { type: "daily", limit: 100 } });
    const par = fake({ id: "parallel", budget: { type: "unknown" } });
    // Both backends are known to be equally fast, so the budget type decides: `you` is the first choice.
    ledger.record({ ts: Date.now() - 1000, backend: "you", outcome: "hits", latencyMs: 5, cost: 1, queryHash: "seed" });
    const r = await search(REQUEST, deps([par, you], { faults: new Map([["you", "quota"]]) }));
    expect(r.verdict).toBe("answered");
    expect(r.coverage.asked.map((a) => `${a.backend}:${a.outcome}`)).toEqual(["you:quota", "parallel:hits"]);
    expect(r.warnings).toContain("quota_degraded");
    expect(you.calls).toBe(0);

    // The cooldown is now in the ledger: the next search skips `you` and still warns.
    const again = await search(REQUEST, deps([par, you], { faults: new Map() }));
    expect(again.coverage.skipped).toEqual([{ backend: "you", reason: "cooldown" }]);
    expect(again.coverage.asked.map((a) => a.backend)).toEqual(["parallel"]);
    expect(again.warnings).toContain("quota_degraded");
  });

  test("all backends failing: not_found_in_asked with full coverage", async () => {
    const outcomes: Outcome[] = [
      { type: "empty" },
      { type: "quota", resumeAt: null, detail: "" },
      { type: "failed", transient: true, detail: "" },
    ];
    const bs = outcomes.map((outcome, i) => fake({ id: `b${i}`, outcome }));
    const off = fake({ id: "off", enabled: false });
    const r = await search(REQUEST, deps([...bs, off]));
    expect(r.verdict).toBe("not_found_in_asked");
    expect(r.hits).toEqual([]);
    expect(r.coverage.asked.map((a) => `${a.backend}:${a.outcome}:${a.hitCount}`)).toEqual(["b0:empty:0", "b1:quota:0", "b2:failed:0"]);
    expect(r.coverage.skipped).toEqual([{ backend: "off", reason: "disabled" }]);
    expect(r.warnings).toEqual(["snippet_only"]);
  });

  test("verify: two families, merged and de-duplicated, no single_index", async () => {
    const dup: Outcome = { type: "hits", hits: [hit("a", 1), { ...hit("a", 2), url: "https://shared.example.com/p" }] };
    const dup2: Outcome = { type: "hits", hits: [{ ...hit("b", 1), url: "http://www.shared.example.com/p/" }, hit("b", 2)] };
    const a = fake({ id: "a", family: "fa", outcome: dup, delayMs: 5 });
    const b = fake({ id: "b", family: "fb", outcome: dup2, delayMs: 30 });
    const r = await search({ ...REQUEST, need: "verify" }, deps([a, b]));
    // Interleaved a, b, a, b before the de-duplication: the shared page is kept from the family that reached it first in that order.
    expect(r.hits.map((h: Hit) => h.url)).toEqual(["https://a.example.com/1", "http://www.shared.example.com/p/", "https://b.example.com/2"]);
    expect(r.warnings).not.toContain("single_index");
  });

  test("verify with 8 hits from each of two families and maxResults 8: both are in the result, no single_index", async () => {
    const a = fake({ id: "a", family: "fa", outcome: hits("a", 8), delayMs: 5 });
    const b = fake({ id: "b", family: "fb", outcome: hits("b", 8), delayMs: 30 });
    const r = await search({ ...REQUEST, need: "verify", maxResults: 8 }, deps([a, b]));
    expect(r.hits).toHaveLength(8);
    expect(new Set(r.hits.map((h) => h.backend))).toEqual(new Set(["a", "b"]));
    expect(r.warnings).not.toContain("single_index");
  });

  test("a ledger that cannot be written still gives the answer", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    ledger.record = () => {
      throw new Error("SQLITE_BUSY");
    };
    const r = await search(REQUEST, deps([fake({ id: "a" })]));
    expect(r.verdict).toBe("answered");
    log.mockRestore();
  });

  test("rejected shows up in coverage and moves on", async () => {
    const a = fake({ id: "a", outcome: { type: "rejected", detail: "HTTP 400" } });
    const r = await search(REQUEST, deps([a, fake({ id: "b" })]));
    expect(r.coverage.asked.map((x) => `${x.backend}:${x.outcome}`)).toEqual(["a:rejected", "b:hits"]);
  });

  test("verify with one family warns single_index", async () => {
    const a = fake({ id: "a", family: "f" });
    const r = await search({ ...REQUEST, need: "verify" }, deps([a]));
    expect(r.warnings).toContain("single_index");
  });

  test("after, newName and recency warnings", async () => {
    const dated: Outcome = {
      type: "hits",
      hits: [{ ...hit("a", 1), date: "2020-01-01" }, { ...hit("a", 2), date: "2026-11-10" }],
    };
    const a = fake({ id: "a", outcome: dated });
    const r = await search({ ...REQUEST, query: "latest thing", after: "2026-01-01", newName: "Zorblax" }, deps([a], { now: () => Date.parse("2026-11-17T12:00:00Z") }));
    expect(r.hits.map((h) => h.date)).toEqual(["2026-11-10"]);
    expect(r.warnings).toContain("near_match");
    expect(r.warnings).not.toContain("stale");
  });

  test("maxResults caps the merged list", async () => {
    const a = fake({ id: "a", outcome: hits("a", 6) });
    const r = await search({ ...REQUEST, maxResults: 3 }, deps([a]));
    expect(r.hits).toHaveLength(3);
  });
});

describe("one look at the ledger per search", () => {
  /** Every method a search could read the ledger with, counted and passed through. */
  function readSpies() {
    return {
      snapshot: spyOn(ledger, "snapshot"),
      stateOf: spyOn(ledger, "stateOf"),
      cooldown: spyOn(ledger, "cooldown"),
      latency: spyOn(ledger, "latency"),
      spentSince: spyOn(ledger, "spentSince"),
      budgetLeft: spyOn(ledger, "budgetLeft"),
    };
  }
  const daily = { type: "daily", limit: 100 } as const;

  test("the snapshot is taken once, for every backend, and shared by the plan and the executor", async () => {
    const spies = readSpies();
    const backends = [fake({ id: "a", budget: daily }), fake({ id: "b", budget: daily }), fake({ id: "c", budget: daily })];
    const r = await search(REQUEST, deps(backends));
    expect(r.verdict).toBe("answered");
    expect(spies.snapshot).toHaveBeenCalledTimes(1);
    expect(spies.stateOf).toHaveBeenCalledTimes(3);
    expect(spies.cooldown).toHaveBeenCalledTimes(3);
    expect(spies.latency).toHaveBeenCalledTimes(3);
    expect(spies.budgetLeft).not.toHaveBeenCalled();
  });

  test("also when the executor hedges and the first call fails: nothing reads the state a second time", async () => {
    const spies = readSpies();
    const slow = fake({ id: "slow", budget: daily, delayMs: 60_000 });
    const quick = fake({ id: "quick", budget: daily, delayMs: 5 });
    const down = fake({ id: "down", budget: daily, outcome: { type: "empty" } });
    const r = await search(REQUEST, deps([down, slow, quick], { config: { hedgeMs: 20, callTimeoutMs: 4000, deadlineMs: 4500 } }));
    expect(r.verdict).toBe("answered");
    expect(r.coverage.asked.length).toBeGreaterThanOrEqual(2);
    expect(spies.snapshot).toHaveBeenCalledTimes(1);
    expect(spies.stateOf).toHaveBeenCalledTimes(3);
    expect(spies.cooldown).toHaveBeenCalledTimes(3);
  });

  test("a snapshot that throws: the search goes on in registry order, with one line on stderr", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      ledger.snapshot = () => {
        throw new Error("SQLITE_BUSY");
      };
      const r = await search(REQUEST, deps([fake({ id: "a" }), fake({ id: "b" })]));
      expect(r.verdict).toBe("answered");
      expect(r.coverage.asked.map((a) => a.backend)).toEqual(["a"]);
      expect(log.mock.calls.filter((c) => String(c[0]).includes("could not read state"))).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  });

  test("a ledger that is shut cannot be read or written, and the search still answers", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      ledger.close();
      const r = await search(REQUEST, deps([fake({ id: "a" })]));
      expect(r.verdict).toBe("answered");
      expect(r.hits.length).toBeGreaterThan(0);
    } finally {
      log.mockRestore();
    }
  });
});


describe("a backend whose budget cannot be read", () => {
  function throwingBudget(id: string) {
    const bad = fake({ id });
    Object.defineProperty(bad, "budget", {
      get() {
        throw new Error("boom");
      },
    });
    return bad;
  }
  const NOW = Date.now();

  function seeded() {
    const metered = fake({ id: "metered", budget: { type: "monthly", limit: 10 }, delayMs: 5 });
    const cool = fake({ id: "cool", delayMs: 5 });
    const good = fake({ id: "good", budget: { type: "daily", limit: 100 }, delayMs: 5 });
    for (let i = 0; i < 10; i++) ledger.record({ ts: NOW - 1000, backend: "metered", outcome: "hits", latencyMs: 100, cost: 1, queryHash: "x" });
    ledger.setCooldown({ backend: "cool", untilTs: NOW + 3_600_000, reason: "quota" });
    return { metered, cool, good };
  }
  const CONFIG_FIXED = { hedgeMs: 5000, callTimeoutMs: 1000, deadlineMs: 2000 };

  test("without it, a backend in quota cooldown and one with its budget used up are skipped, not called", async () => {
    const { metered, cool, good } = seeded();
    const r = await search(REQUEST, deps([cool, metered, good], { config: CONFIG_FIXED, now: () => NOW }));
    expect(r.verdict).toBe("answered");
    expect([cool.calls, metered.calls, good.calls]).toEqual([0, 0, 1]);
  });

  test("with it among the backends, the others keep their cooldown and spend: still skipped, not called", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const { metered, cool, good } = seeded();
      const bad = throwingBudget("bad");
      const r = await search(REQUEST, deps([cool, metered, bad, good], { config: CONFIG_FIXED, now: () => NOW }));
      expect(r.verdict).toBe("answered");
      expect([cool.calls, metered.calls, good.calls]).toEqual([0, 0, 1]);
      // The snapshot was not lost as a whole.
      expect(log.mock.calls.filter((c) => String(c[0]).includes("could not read state"))).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
  });

  test("the ledger snapshot gives it the empty state plus its cooldown, and the others their own", () => {
    const { metered, cool } = seeded();
    const bad = throwingBudget("bad");
    ledger.setCooldown({ backend: "bad", untilTs: NOW + 60_000, reason: "throttled" });
    const snap = ledger.snapshot([cool, bad, metered], NOW);
    expect(snap.bad).toEqual({ cooldown: { backend: "bad", untilTs: NOW + 60_000, reason: "throttled" }, spentInWindow: 0, spentToday: 0, medianLatencyMs: null, p90LatencyMs: null, recentCalls: 0, recentMisses: 0 });
    expect(snap.cool?.cooldown?.reason).toBe("quota");
    expect(snap.metered?.spentInWindow).toBe(10);
  });

  test("a failing SQL statement is still what gives no snapshot at all", () => {
    const bad = throwingBudget("bad");
    ledger.close();
    expect(() => ledger.snapshot([fake({ id: "a" }), bad], NOW)).toThrow();
  });
});

describe("decision engine: parallel pre-classification and post-search gate", () => {
  const SOURCE = { provider: "gemini", model: "gemini-decision-1" };
  type Unsourced<T> = Omit<T, "source">;
  const sourced = <T extends object>(verdict: T | null): (T & { source: typeof SOURCE }) | null =>
    verdict === null ? null : { ...verdict, source: SOURCE };

  function fakeDecision(opts: {
    pre?: Unsourced<PreDecision> | null | (() => Promise<Unsourced<PreDecision> | null>);
    gates?: (Unsourced<GateVerdict> | null)[];
  }): DecisionEngine & { classifyCalls: number; gateCalls: number } {
    const queue = [...(opts.gates ?? [])];
    const engine: DecisionEngine & { classifyCalls: number; gateCalls: number } = {
      classifyCalls: 0,
      gateCalls: 0,
      enabled: () => true,
      async classify() {
        engine.classifyCalls++;
        if (typeof opts.pre === "function") return sourced(await opts.pre());
        return sourced(opts.pre ?? null);
      },
      async gate() {
        engine.gateCalls++;
        return sourced(queue.length > 0 ? (queue.shift() ?? null) : null);
      },
      async warm() {},
    };
    return engine;
  }

  test("Pass 1 starts immediately without waiting for pre-classification; gate drops junk and ranks best first", async () => {
    const events: string[] = [];
    const general = fake({
      id: "you",
      delayMs: 10,
      outcome: { type: "hits", hits: [hit("you", 1), hit("you", 2), hit("you", 3)] },
    });
    const origSearch = general.search.bind(general);
    general.search = async (req, sig) => {
      events.push("pass1_start");
      return origSearch(req, sig);
    };

    const decision = fakeDecision({
      pre: async () => {
        await Bun.sleep(25);
        events.push("pre_done");
        return { kind: "entity", kindConfidence: 0.9, exact: 0.1, recencyScore: 3.1, chinese: 0.05, latencyMs: 25 };
      },
      gates: [{ relevance: [0.12, 0.95, 0.72], answerable: 0.92, conflict: 0.05, sameName: null, latencyMs: 30 }],
    });

    const r = await search({ ...REQUEST, query: "gemini decision api pricing" }, deps([general], { decision }));
    expect(events[0]).toBe("pass1_start");
    expect(r.classification.kind).toBe("entity");
    expect(r.classification.recencyDays).toBe(90);
    expect(r.hits.map((h) => [h.url, h.relevance])).toEqual([
      ["https://you.example.com/2", 0.95],
      ["https://you.example.com/3", 0.72],
    ]);
    expect(r.decision).toEqual({
      provider: "gemini",
      model: "gemini-decision-1",
      preClassified: true,
      gated: true,
      gateReasons: ["weak_match"],
      secondPass: false,
      answerable: 0.92,
      droppedHits: 1,
      latencyMs: 55,
    });
  });

  test("low answerable triggers Pass 2 failover to a second index family and upgrades hits", async () => {
    const specialist = fake({ id: "hn", family: "hn", specialties: ["discussion"], general: false, delayMs: 5, outcome: hits("hn", 2) });
    const general = fake({ id: "you", family: "you", general: true, delayMs: 5, outcome: hits("you", 2) });
    const decision = fakeDecision({
      gates: [
        { relevance: [0.18, 0.21], answerable: 0.25, conflict: 0.0, sameName: null, latencyMs: 20 },
        { relevance: [0.18, 0.21, 0.94, 0.88], answerable: 0.93, conflict: 0.0, sameName: null, latencyMs: 22 },
      ],
    });

    const r = await search({ ...REQUEST, query: "reddit thoughts on bun sqlite" }, deps([specialist, general], { decision }));
    expect(decision.classifyCalls).toBe(0);
    expect(decision.gateCalls).toBe(2);
    expect(r.decision?.secondPass).toBe(true);
    expect(r.coverage.asked.map((a) => a.backend)).toEqual(["hn", "you"]);
    expect(r.hits.map((h) => h.backend)).toEqual(["you", "you"]);
  });

  test("parallel pre-classifier discovering a missed specialist triggers Pass 2 against that specialist", async () => {
    const general = fake({ id: "you", family: "you", general: true, delayMs: 5, outcome: hits("you", 2) });
    const paper = fake({ id: "openalex", family: "openalex", specialties: ["paper"], general: false, delayMs: 5, outcome: hits("openalex", 2) });
    const decision = fakeDecision({
      pre: { kind: "paper", kindConfidence: 0.91, exact: 0.1, recencyScore: 0.5, chinese: 0.02, latencyMs: 12 },
      gates: [
        { relevance: [0.68, 0.65], answerable: 0.72, conflict: 0.0, sameName: null, latencyMs: 15 },
        { relevance: [0.68, 0.65, 0.96, 0.91], answerable: 0.95, conflict: 0.0, sameName: null, latencyMs: 15 },
      ],
    });

    const r = await search({ ...REQUEST, query: "flashattention memory hierarchy derivation" }, deps([general, paper], { decision }));
    expect(r.classification.kind).toBe("paper");
    expect(r.decision?.secondPass).toBe(true);
    expect(r.coverage.asked.map((a) => a.backend)).toEqual(["you", "openalex"]);
    expect(r.hits[0]!.backend).toBe("openalex");
  });

  test("conflict, low_relevance and semantic near_match warnings propagate, and single snapshot holds", async () => {
    const snapshotSpy = spyOn(ledger, "snapshot");
    const only = fake({ id: "you", family: "you", delayMs: 5, outcome: hits("you", 2) });
    const decision = fakeDecision({
      gates: [{ relevance: [0.15, 0.22], answerable: 0.2, conflict: 0.82, sameName: 0.2, latencyMs: 15 }],
    });

    const r = await search({ ...REQUEST, query: "check Zorblax", newName: "Result 1" }, deps([only], { decision }));
    expect(r.warnings).toContain("conflict");
    expect(r.warnings).toContain("low_relevance");
    expect(r.warnings).toContain("near_match");
    expect(r.hits).toHaveLength(2);
    expect(snapshotSpy).toHaveBeenCalledTimes(1);
  });

  test("decision errors degrade cleanly to Pass 1 hits without failing the search", async () => {
    const only = fake({ id: "you", delayMs: 5, outcome: hits("you", 2) });
    const broken: DecisionEngine = {
      enabled: () => true,
      classify: async () => {
        throw new Error("boom");
      },
      gate: async () => {
        throw new Error("boom");
      },
      warm: async () => {},
    };
    const r = await search(REQUEST, deps([only], { decision: broken }));
    expect(r.verdict).toBe("answered");
    expect(r.hits).toHaveLength(2);
    expect(r.decision).toBeUndefined();
  });

  test("Pass 2 skips paid backends when Pass 1 has hits, and includes Pass 2 hits even when Pass 1 filled candidateCap", async () => {
    const free1 = fake({ id: "free1", family: "f1", outcome: hits("free1", 20) });
    const free2 = fake({ id: "free2", family: "f2", outcome: hits("free2", 20) });
    const paid = fake({ id: "paid", family: "fp", budget: { type: "paid", usdPerCall: 0.00075 }, cost: 0.00075, outcome: hits("paid", 20) });
    const seenBackends: string[][] = [];
    const decision: DecisionEngine = {
      enabled: () => true,
      classify: async () => null,
      warm: async () => {},
      async gate(_q, hs) {
        seenBackends.push([...new Set(hs.map((h) => h.backend))]);
        return {
          relevance: hs.map((h) => (h.backend === "free2" ? 0.96 : 0.45)),
          answerable: seenBackends.length === 1 ? 0.4 : 0.92,
          conflict: 0,
          sameName: null,
          latencyMs: 5,
          source: SOURCE,
        };
      },
    };
    const r = await search({ ...REQUEST, query: "how to bake", maxResults: 20 }, deps([free1, free2, paid], { decision }));
    expect(paid.calls).toBe(0);
    expect(seenBackends[1]).toContain("free2");
    expect(r.hits[0]!.backend).toBe("free2");
    expect(ledger.spentSince("paid", 0)).toBe(0);

    // Discriminating check: even with NO free2 available, Pass 2 must still skip paid when Pass 1 returned hits.
    const freeOnly = fake({ id: "free1", family: "f1", outcome: hits("free1", 4) });
    const paidOnly = fake({ id: "paid", family: "fp", budget: { type: "paid", usdPerCall: 0.00075 }, cost: 0.00075, outcome: hits("paid", 4) });
    const rPaidBlocked = await search(
      { ...REQUEST, query: "how to bake", maxResults: 4 },
      deps([freeOnly, paidOnly], {
        decision: fakeDecision({ gates: [{ relevance: [0.4, 0.4, 0.4, 0.4], answerable: 0.3, conflict: 0, sameName: null, latencyMs: 5 }] }),
      }),
    );
    expect(paidOnly.calls).toBe(0);
    expect(rPaidBlocked.coverage.asked.map((a) => a.backend)).toEqual(["free1"]);
  });

  test("stale hits older than `after` fail over to the next backend instead of terminating early", async () => {
    const stale = fake({ id: "stale", outcome: { type: "hits", hits: [hit("stale", 1, "2020-01-02")] } });
    const fresh = fake({ id: "fresh", outcome: { type: "hits", hits: [hit("fresh", 1, "2026-01-01")] } });
    const r = await search({ ...REQUEST, after: "2025-01-01" }, deps([stale, fresh]));
    expect(r.verdict).toBe("answered");
    expect(fresh.calls).toBe(1);
    expect(r.hits[0]!.backend).toBe("fresh");
    expect(r.coverage.asked.map((a) => `${a.backend}:${a.outcome}`)).toEqual(["stale:empty", "fresh:hits"]);
  });

  test("Pass 1 empty still runs Pass 2 when pre-classifier discovers a specialist, and reconciles coverage.skipped", async () => {
    const general = fake({ id: "general", outcome: { type: "empty" } });
    const scholar = fake({ id: "scholar", specialties: ["paper"], general: false, outcome: hits("scholar", 2) });
    const decision = fakeDecision({
      pre: { kind: "paper", kindConfidence: 0.95, exact: 0.1, recencyScore: 0, chinese: 0, latencyMs: 5 },
      gates: [{ relevance: [0.95, 0.9], answerable: 0.95, conflict: 0, sameName: null, latencyMs: 5 }],
    });
    const r = await search(REQUEST, deps([general, scholar], { decision }));
    expect(r.verdict).toBe("answered");
    expect(scholar.calls).toBe(1);
    expect(r.coverage.asked.map((a) => a.backend)).toEqual(["general", "scholar"]);
    expect(r.coverage.skipped.map((s) => s.backend)).not.toContain("scholar");
  });

  test("gate2 failure preserves Pass 1 conflict warning, relevance filtering, and decision trace", async () => {
    const a = fake({ id: "a", family: "fa", outcome: hits("a", 2) });
    const b = fake({ id: "b", family: "fb", outcome: hits("b", 2) });
    const decision = fakeDecision({
      gates: [{ relevance: [0.05, 0.95], answerable: 0.4, conflict: 0.95, sameName: null, latencyMs: 10 }, null],
    });
    const r = await search({ ...REQUEST, query: "how to bake", maxResults: 3 }, deps([a, b], { decision }));
    expect(r.warnings).toContain("conflict");
    expect(r.hits.map((h) => h.title)).not.toContain("a 1");
    expect(r.hits[0]!.title).toBe("a 2");
    expect(r.decision?.gated).toBe(true);
    expect(r.decision?.secondPass).toBe(true);
  });

  test("verify with gate preserves cross-family diversity under maxResults cut", async () => {
    const a = fake({ id: "a", family: "fa", outcome: hits("a", 2) });
    const b = fake({ id: "b", family: "fb", outcome: hits("b", 2) });
    const decision = fakeDecision({
      gates: [{ relevance: [0.98, 0.75, 0.96, 0.74], answerable: 0.95, conflict: 0, sameName: null, latencyMs: 5 }],
    });
    const r = await search({ ...REQUEST, need: "verify", maxResults: 2 }, deps([a, b], { decision }));
    expect(new Set(r.hits.map((h) => h.backend))).toEqual(new Set(["a", "b"]));
  });

  test("hanging pre-classifier does not add 450ms to a fast Pass 1 + gate", async () => {
    const a = fake({ id: "a", outcome: hits("a", 2) });
    const decision: DecisionEngine = {
      enabled: () => true,
      classify: () => new Promise(() => {}),
      gate: async (_q, hs) => ({ relevance: hs.map(() => 0.95), answerable: 0.95, conflict: 0, sameName: null, latencyMs: 1, source: SOURCE }),
      warm: async () => {},
    };
    const r = await search(REQUEST, deps([a], { decision }));
    expect(r.verdict).toBe("answered");
    expect(r.elapsedMs).toBeLessThan(250);
  });

  describe("when the gate runs", () => {
    const carrying = (backend: string, count: number): Outcome => ({
      type: "hits",
      hits: Array.from({ length: count }, (_, i) => ({
        title: `SQLite WAL mode explained ${i + 1}`,
        url: `https://${backend}.example.com/wal-${i + 1}`,
        snippet: "How write-ahead logging works in SQLite.",
        date: null,
        backend,
      })),
    });
    const QUERY = { ...REQUEST, query: "sqlite wal mode" };

    test("a strong lexical match skips the gate and the hits go out as returned", async () => {
      const a = fake({ id: "a", outcome: carrying("a", 3) });
      const decision = fakeDecision({ gates: [{ relevance: [0.1, 0.1, 0.1], answerable: 0.1, conflict: 0, sameName: null, latencyMs: 5 }] });
      const r = await search(QUERY, deps([a], { decision }));
      expect(decision.gateCalls).toBe(0);
      expect(r.hits).toHaveLength(3);
      expect(r.decision).toBeUndefined();
    });

    test("verify and new_name make the gate run even on a strong match", async () => {
      const a = fake({ id: "a", family: "fa", outcome: carrying("a", 2) });
      const b = fake({ id: "b", family: "fb", outcome: carrying("b", 2) });
      const verdict = { relevance: [0.9, 0.9, 0.9, 0.9], answerable: 0.9, conflict: 0, sameName: 0.9, latencyMs: 5 };
      const verify = await search({ ...QUERY, need: "verify" }, deps([a, b], { decision: fakeDecision({ gates: [verdict] }) }));
      expect(verify.decision?.gateReasons).toEqual(["verify"]);
      const named = await search({ ...QUERY, newName: "sqlite" }, deps([a, b], { decision: fakeDecision({ gates: [verdict] }) }));
      expect(named.decision?.gateReasons).toEqual(["new_name"]);
    });

    test("pre-classification that reveals an untried specialist runs the gate, and a low answerable starts Pass 2", async () => {
      const general = fake({ id: "general", outcome: carrying("general", 3) });
      const scholar = fake({ id: "scholar", specialties: ["paper"], general: false, outcome: hits("scholar", 2) });
      const decision = fakeDecision({
        pre: { kind: "paper", kindConfidence: 0.95, exact: 0.1, recencyScore: 0, chinese: 0, latencyMs: 5 },
        gates: [
          { relevance: [0.6, 0.6, 0.6], answerable: 0.5, conflict: 0, sameName: null, latencyMs: 5 },
          { relevance: [0.6, 0.6, 0.6, 0.9, 0.9], answerable: 0.9, conflict: 0, sameName: null, latencyMs: 5 },
        ],
      });
      const r = await search({ ...QUERY, query: "sqlite wal mode" }, deps([general, scholar], { decision }));
      expect(decision.classifyCalls).toBe(1);
      expect(r.decision?.gateReasons).toEqual(["discovered_specialist"]);
      expect(r.decision?.secondPass).toBe(true);
      expect(scholar.calls).toBe(1);
    });

    test("a sure rule classification does not consult the pre-classifier, even for verify", async () => {
      const a = fake({ id: "a", family: "fa", outcome: carrying("a", 2) });
      const b = fake({ id: "b", family: "fb", outcome: carrying("b", 2) });
      const decision = fakeDecision({ gates: [{ relevance: [0.9, 0.9, 0.9, 0.9], answerable: 0.9, conflict: 0, sameName: null, latencyMs: 5 }] });
      await search({ ...QUERY, query: "sqlite wal mode documentation", need: "verify" }, deps([a, b], { decision }));
      expect(decision.classifyCalls).toBe(0);
      expect(decision.gateCalls).toBe(1);
    });
  });

  test("failed paid backend records 0 cost in ledger", async () => {
    const paid = fake({
      id: "deepseek",
      budget: { type: "paid", usdPerCall: 0.00075 },
      cost: 0.00075,
      outcome: { type: "failed", transient: false, detail: "HTTP 402: no balance" },
    });
    await search(REQUEST, deps([paid]));
    expect(ledger.summary(0)).toEqual([{ backend: "deepseek", outcome: "failed", calls: 1, cost: 0 }]);
  });
});
