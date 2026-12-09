import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Backend } from "../outcome.ts";
import { hashQuery, Ledger, median, percentile, QUERIES, switchToWal, THROTTLE_RUN_ROWS, type CallOutcome } from "./store.ts";

const NOW = Date.parse("2026-11-17T12:00:00Z");
const DAY = 86_400_000;

function backend(id: string, budget: Backend["budget"]): Backend {
  return {
    id,
    family: id,
    specialties: [],
    general: true,
    semanticOnly: false,
    quality: null,
    budget,
    costOf: () => 1,
    enabled: () => true,
    search: async () => ({ type: "empty" }),
  };
}

let ledger: Ledger;
beforeEach(() => {
  ledger = new Ledger(":memory:");
});

function add(b: string, outcome: CallOutcome, ts: number, latencyMs = 100, cost = 1) {
  ledger.record({ ts, backend: b, outcome, latencyMs, cost, queryHash: "h" });
}

describe("median", () => {
  test("odd, even, empty", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});

describe("hashQuery", () => {
  test("is stable, short and not the query", () => {
    expect(hashQuery(" Hello ")).toBe(hashQuery("hello"));
    expect(hashQuery("hello")).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("budget arithmetic", () => {
  test("spentSince includes the exact start of the budget window", () => {
    const start = Date.parse("2026-11-17T00:00:00Z");
    add("a", "hits", start - 1, 100, 4);
    add("a", "hits", start, 100, 2);
    add("a", "hits", start + 1, 100, 1);
    expect(ledger.spentSince("a", start)).toBe(3);
  });

  test("daily budget counts only today's cost", () => {
    const you = backend("you", { type: "daily", limit: 100 });
    add("you", "hits", NOW - DAY, 100, 5);
    add("you", "hits", NOW - 1000, 100, 1);
    add("you", "aborted", NOW - 500, 100, 1);
    expect(ledger.budgetLeft(you, NOW)).toBe(98);
    expect(ledger.stateOf(you, NOW).spentToday).toBe(2);
  });

  test("monthly budget counts the month, spentToday only today", () => {
    const m = backend("m", { type: "monthly", limit: 1000 });
    add("m", "hits", Date.parse("2026-11-02T00:00:00Z"), 100, 10);
    add("m", "hits", NOW - 1000, 100, 3);
    add("m", "hits", Date.parse("2026-10-31T23:00:00Z"), 100, 99);
    const s = ledger.stateOf(m, NOW);
    expect(s.spentInWindow).toBe(13);
    expect(s.spentToday).toBe(3);
    expect(ledger.budgetLeft(m, NOW)).toBe(987);
  });

  test("uncounted budgets report null", () => {
    expect(ledger.budgetLeft(backend("hn", { type: "unmetered" }), NOW)).toBeNull();
    expect(ledger.budgetLeft(backend("p", { type: "unknown" }), NOW)).toBeNull();
  });
});

describe("percentile", () => {
  test("nearest rank", () => {
    expect(percentile([5, 1, 3, 2, 4], 0.9)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(percentile([7], 0.9)).toBe(7);
    expect(percentile([], 0.9)).toBeNull();
  });
});

describe("latency", () => {
  test("median of the last 20 successful calls only", () => {
    for (let i = 0; i < 5; i++) add("a", "hits", NOW - 100_000 + i, 5000);
    for (let i = 0; i < 20; i++) add("a", "hits", NOW - 50_000 + i, 100 + i);
    add("a", "failed", NOW, 9999);
    add("a", "empty", NOW, 8888);
    // newest 20 hits are 100..119, median 109.5 rounds in storage only per row
    expect(ledger.latency("a").medianLatencyMs).toBe(109.5);
  });
  test("null without samples", () => {
    expect(ledger.latency("none")).toEqual({ medianLatencyMs: null, p90LatencyMs: null });
  });
  test("the 90th percentile of the last 20 hits, nearest rank, read by the same query as the median", () => {
    for (let i = 0; i < 5; i++) add("a", "hits", NOW - 100_000 + i, 9000);
    for (let i = 0; i < 20; i++) add("a", "hits", NOW - 50_000 + i, 100 * (i + 1));
    add("a", "failed", NOW, 9999);
    // newest 20 hits are 100..2000: the 18th of 20 is 1800
    expect(ledger.latency("a")).toEqual({ medianLatencyMs: 1050, p90LatencyMs: 1800 });
  });
  test("no percentile with fewer than 8 samples: the slowest call alone is not a tail", () => {
    for (let i = 0; i < 7; i++) add("a", "hits", NOW - 1000 + i, i === 6 ? 4000 : 300);
    expect(ledger.latency("a")).toEqual({ medianLatencyMs: 300, p90LatencyMs: null });
    add("a", "hits", NOW, 300);
    expect(ledger.latency("a").p90LatencyMs).toBe(4000);
  });
  test("the state carries both", () => {
    for (let i = 0; i < 10; i++) add("a", "hits", NOW - 1000 + i, 100 * (i + 1));
    expect(ledger.stateOf(backend("a", { type: "unmetered" }), NOW)).toMatchObject({ medianLatencyMs: 550, p90LatencyMs: 900 });
  });
});

describe("cooldowns", () => {
  test("active until the end time, then gone", () => {
    ledger.setCooldown({ backend: "you", untilTs: NOW + 1000, reason: "quota" });
    expect(ledger.cooldown("you", NOW)?.reason).toBe("quota");
    expect(ledger.cooldown("you", NOW + 1000)).toBeNull();
    expect(ledger.cooldown("other", NOW)).toBeNull();
  });
  test("setting again replaces", () => {
    ledger.setCooldown({ backend: "you", untilTs: NOW + 1000, reason: "a" });
    ledger.setCooldown({ backend: "you", untilTs: NOW + 5000, reason: "b" });
    expect(ledger.cooldown("you", NOW)).toEqual({ backend: "you", untilTs: NOW + 5000, reason: "b" });
  });
});

describe("consecutiveFailures", () => {
  test("counts newest failures, ignores aborted, stops at a success", () => {
    add("a", "hits", NOW - 5);
    add("a", "failed", NOW - 4);
    add("a", "aborted", NOW - 3);
    add("a", "failed", NOW - 2);
    add("a", "failed", NOW - 1);
    expect(ledger.consecutiveFailures("a")).toBe(3);
    add("a", "empty", NOW);
    expect(ledger.consecutiveFailures("a")).toBe(0);
  });
});

describe("file storage", () => {
  test("creates the directory, uses WAL and is shared between handles", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "sr-ledger-")), "nested");
    const path = join(dir, "ledger.db");
    const a = new Ledger(path);
    const b = new Ledger(path);
    a.record({ ts: NOW, backend: "you", outcome: "hits", latencyMs: 1, cost: 1, queryHash: "h" });
    expect(b.spentSince("you", 0)).toBe(1);
    a.close();
    b.close();
  });

  test("a file that is not a database is refused at once: only a lock is worth waiting for", () => {
    const path = join(mkdtempSync(join(tmpdir(), "sr-ledger-")), "ledger.db");
    writeFileSync(path, "not a database, only text where the SQLite header should be\n".repeat(20));
    const started = performance.now();
    expect(() => new Ledger(path)).toThrow("not a database");
    // Waiting for a lock may take 3 s; refusing takes no wait at all.
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe("throttleRun", () => {
  test("counts throttled calls after the last answered call; hits and empty both end the run, a failure does not", () => {
    add("a", "throttled", NOW - 8);
    add("a", "hits", NOW - 7);
    add("a", "throttled", NOW - 6);
    add("a", "empty", NOW - 5);
    add("a", "throttled", NOW - 4);
    add("a", "aborted", NOW - 3);
    add("a", "failed", NOW - 2);
    add("a", "throttled", NOW - 1);
    expect(ledger.throttleRun("a", NOW)).toBe(2);
    add("a", "empty", NOW);
    expect(ledger.throttleRun("a", NOW)).toBe(0);
    expect(ledger.throttleRun("none", NOW)).toBe(0);
  });
  test("a throttle exactly 24 hours old still counts; one a millisecond older does not", () => {
    add("a", "throttled", NOW - DAY);
    expect(ledger.throttleRun("a", NOW)).toBe(1);
    expect(ledger.throttleRun("a", NOW + 1)).toBe(0);
  });
  test("throttles more than 24 hours old are not counted", () => {
    add("a", "throttled", NOW - DAY - 1000);
    add("a", "throttled", NOW - DAY + 1000);
    add("a", "throttled", NOW);
    expect(ledger.throttleRun("a", NOW)).toBe(2);
  });
});

describe("consecutiveRejections", () => {
  test("counts newest rejected calls, ignores aborted, stops at any other outcome", () => {
    add("a", "rejected", NOW - 5);
    add("a", "failed", NOW - 4);
    add("a", "rejected", NOW - 3);
    add("a", "aborted", NOW - 2);
    add("a", "rejected", NOW - 1);
    expect(ledger.consecutiveRejections("a")).toBe(2);
    add("a", "empty", NOW);
    expect(ledger.consecutiveRejections("a")).toBe(0);
    expect(ledger.consecutiveRejections("none")).toBe(0);
  });
});

describe("recent", () => {
  test("counts the newest 20 calls that were not aborted, and those of them without hits", () => {
    expect(ledger.recent("none")).toEqual({ recentCalls: 0, recentMisses: 0 });
    add("a", "hits", NOW - 5);
    add("a", "aborted", NOW - 4);
    add("a", "throttled", NOW - 3);
    add("a", "empty", NOW - 2);
    add("a", "rejected", NOW - 1);
    expect(ledger.recent("a")).toEqual({ recentCalls: 4, recentMisses: 3 });
    for (let i = 0; i < 25; i++) add("b", i < 5 ? "empty" : "hits", NOW - 100 + i);
    expect(ledger.recent("b")).toEqual({ recentCalls: 20, recentMisses: 0 });
    expect(ledger.stateOf(backend("a", { type: "unmetered" }), NOW)).toMatchObject({ recentCalls: 4, recentMisses: 3 });
  });
});

describe("blocked calls", () => {
  test("end both the rejection and the failure streak and are kept in the summary", () => {
    add("a", "rejected", NOW - 3);
    add("a", "failed", NOW - 2);
    add("a", "blocked", NOW - 1);
    expect(ledger.consecutiveRejections("a")).toBe(0);
    expect(ledger.consecutiveFailures("a")).toBe(0);
    expect(ledger.summary(0).map((r) => r.outcome)).toContain("blocked");
  });
});

describe("cooldown is never shortened", () => {
  test("a shorter later one leaves the longer one and its reason", () => {
    ledger.setCooldown({ backend: "you", untilTs: NOW + 9000, reason: "quota" });
    ledger.setCooldown({ backend: "you", untilTs: NOW + 1000, reason: "throttled" });
    expect(ledger.cooldown("you", NOW)).toEqual({ backend: "you", untilTs: NOW + 9000, reason: "quota" });
  });
  test("a longer later one replaces a shorter one", () => {
    ledger.setCooldown({ backend: "you", untilTs: NOW + 9000, reason: "quota" });
    ledger.setCooldown({ backend: "you", untilTs: NOW + 20_000, reason: "throttled" });
    expect(ledger.cooldown("you", NOW + 10_000)).toEqual({ backend: "you", untilTs: NOW + 20_000, reason: "throttled" });
  });
});

describe("rejected calls", () => {
  test("are recorded and break the failed streak", () => {
    add("a", "failed", NOW - 2);
    add("a", "rejected", NOW - 1);
    add("a", "failed", NOW);
    expect(ledger.consecutiveFailures("a")).toBe(1);
    expect(ledger.summary(0).map((r) => r.outcome)).toContain("rejected");
  });
});

describe("switching a file to WAL", () => {
  const failing = (code: string, times: number) => {
    let calls = 0;
    return {
      calls: () => calls,
      run: () => {
        calls++;
        if (calls <= times) throw Object.assign(new Error(`${code} on attempt ${calls}`), { code });
      },
    };
  };

  test("a busy answer, which SQLite gives at once when two openers would deadlock, is tried again until the switch goes through", () => {
    const db = failing("SQLITE_BUSY", 10);
    switchToWal(db);
    expect(db.calls()).toBe(11);
  });

  test("any other error is thrown at once", () => {
    const db = failing("SQLITE_NOTADB", 1);
    expect(() => switchToWal(db)).toThrow("SQLITE_NOTADB on attempt 1");
    expect(db.calls()).toBe(1);
  });
});

describe("opening a database another process holds", () => {
  test("waits for the lock instead of failing at the WAL pragma", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sr-ledger-lock-"));
    const path = join(dir, "ledger.db");
    // A second process takes the write lock on a fresh database and holds it for 700 ms.
    const holder = Bun.spawn(
      [
        "bun",
        "-e",
        `import { Database } from "bun:sqlite";
         const db = new Database(process.argv[1], { create: true });
         db.run("CREATE TABLE t (x)");
         db.run("BEGIN EXCLUSIVE");
         console.log("locked");
         await Bun.sleep(700);
         db.run("COMMIT");`,
        path,
      ],
      { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "" } },
    );
    const reader = holder.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("locked");
    const opened = new Ledger(path);
    opened.record({ ts: NOW, backend: "you", outcome: "hits", latencyMs: 1, cost: 1, queryHash: "h" });
    expect(opened.spentSince("you", 0)).toBe(1);
    opened.close();
    await holder.exited;
  });
});

describe("a lock another connection holds", () => {
  // In WAL mode a writer blocks every other writer and no reader. The ledger is used on the event loop of a process that
  // answers searches, so a lock held elsewhere must cost a statement a quarter of a second, not the three seconds the
  // open allows (SPEC "Ledger"). The bounds below are far above 250 ms so that a slow machine passes, and far below 3000.
  const BOUND_MS = 1500;
  const row = { ts: NOW, backend: "you", outcome: "hits", latencyMs: 1, cost: 1, queryHash: "h" } as const;
  let dir: string;
  let shared: Ledger;
  let holder: Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sr-ledger-busy-"));
    const path = join(dir, "ledger.db");
    shared = new Ledger(path);
    shared.record({ ...row, ts: 1000, backend: "old" });
    holder = new Database(path);
    holder.run("BEGIN IMMEDIATE");
  });
  afterEach(() => {
    try {
      holder.run("ROLLBACK");
    } catch {
      // already ended by the test
    }
    holder.close();
    shared.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function elapsedOf(step: () => void): { took: number; error: unknown } {
    const t0 = performance.now();
    let error: unknown = null;
    try {
      step();
    } catch (e) {
      error = e;
    }
    return { took: performance.now() - t0, error };
  }

  test("a write gives up within the busy timeout instead of waiting for the lock", () => {
    const { took, error } = elapsedOf(() => shared.record(row));
    expect(String(error)).toMatch(/locked|busy/i);
    expect(took).toBeLessThan(BOUND_MS);
  });

  test("so does a cooldown write and a prune that has something to delete", () => {
    for (const write of [() => shared.setCooldown({ backend: "you", untilTs: NOW, reason: "quota" }), () => shared.pruneCallsBefore(NOW)]) {
      const { took, error } = elapsedOf(write);
      expect(String(error)).toMatch(/locked|busy/i);
      expect(took).toBeLessThan(BOUND_MS);
    }
  });

  test("a prune with nothing to delete looks first and takes no write lock", () => {
    const { took, error } = elapsedOf(() => expect(shared.pruneCallsBefore(1000)).toBe(0));
    expect(error).toBeNull();
    expect(took).toBeLessThan(BOUND_MS);
  });

  test("the reads of a search are not held up by the lock, and the ledger writes again once it is gone", () => {
    const b = backend("old", { type: "daily", limit: 10 });
    const { took, error } = elapsedOf(() => expect(shared.snapshot([b], NOW)["old"]!.spentToday).toBe(0));
    expect(error).toBeNull();
    expect(took).toBeLessThan(BOUND_MS);
    holder.run("ROLLBACK");
    shared.record(row);
    expect(shared.spentSince("you", 0)).toBe(1);
  });
});

describe("pruneCallsBefore", () => {
  test("deletes the calls older than the cut and nothing else, and says how many", () => {
    add("a", "hits", 1000);
    add("a", "failed", 2000);
    add("b", "empty", 2999);
    add("a", "hits", 3000); // exactly at the cut: kept
    add("b", "hits", 4000);
    ledger.setCooldown({ backend: "a", untilTs: 500, reason: "quota" }); // an expired cooldown row is not a call
    expect(ledger.pruneCallsBefore(3000)).toBe(3);
    expect(ledger.summary(0)).toEqual([
      { backend: "a", outcome: "hits", calls: 1, cost: 1 },
      { backend: "b", outcome: "hits", calls: 1, cost: 1 },
    ]);
    expect(ledger.cooldowns(0)).toHaveLength(1);
    expect(ledger.pruneCallsBefore(3000)).toBe(0);
  });

  test("an empty ledger and a cut below every call delete nothing", () => {
    expect(ledger.pruneCallsBefore(NOW)).toBe(0);
    add("a", "hits", NOW);
    expect(ledger.pruneCallsBefore(NOW)).toBe(0);
    expect(ledger.summary(0)).toHaveLength(1);
  });
});

describe("throttleRun reads a bounded part of the ledger", () => {
  test("a run longer than the cap counts the cap and no more", () => {
    for (let i = 0; i < THROTTLE_RUN_ROWS * 3; i++) add("a", "throttled", NOW - i);
    expect(ledger.throttleRun("a", NOW)).toBe(THROTTLE_RUN_ROWS);
  });

  test("thousands of older calls, of any kind, do not change the answer", () => {
    for (let i = 0; i < 3000; i++) add("a", i % 3 === 0 ? "hits" : "throttled", NOW - 2 * DAY - i);
    for (let i = 0; i < 4; i++) add("a", "throttled", NOW - i);
    expect(ledger.throttleRun("a", NOW)).toBe(4);
    add("a", "hits", NOW + 1);
    expect(ledger.throttleRun("a", NOW + 2)).toBe(0);
  });

  test("the per-backend questions are served by the (backend, ts) index: no table scan, no sort", () => {
    const dir = mkdtempSync(join(tmpdir(), "sr-ledger-plan-"));
    const path = join(dir, "ledger.db");
    new Ledger(path).close();
    const db = new Database(path, { readonly: true });
    try {
      const params: Record<keyof typeof QUERIES, (string | number)[]> = { consecutive: ["a"], throttleRun: ["a", 0], latency: ["a", 20], recent: ["a", 20] };
      for (const name of Object.keys(QUERIES) as (keyof typeof QUERIES)[]) {
        const plan = (db.query(`EXPLAIN QUERY PLAN ${QUERIES[name]}`).all(...params[name]) as { detail: string }[]).map((r) => r.detail).join(" | ");
        expect(plan, name).toContain("calls_backend_ts");
        expect(plan, name).not.toContain("SCAN");
        expect(plan, name).not.toContain("TEMP B-TREE");
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the (backend, ts) index", () => {
  const indexNames = (path: string): string[] => {
    const db = new Database(path, { readonly: true });
    try {
      return (db.query("PRAGMA index_list(calls)").all() as { name: string }[]).map((r) => r.name);
    } finally {
      db.close();
    }
  };

  test("exists on a fresh file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sr-ledger-index-"));
    const path = join(dir, "ledger.db");
    new Ledger(path).close();
    expect(indexNames(path)).toContain("calls_backend_ts");
    expect(indexNames(path)).toContain("calls_ts");
    const db = new Database(path, { readonly: true });
    const plan = (db.query("EXPLAIN QUERY PLAN SELECT 1 FROM calls WHERE ts < ? LIMIT 1").all(1000) as { detail: string }[])
      .map((r) => r.detail)
      .join(" | ");
    db.close();
    expect(plan).toContain("calls_ts");
    expect(plan).not.toContain("SCAN");
    rmSync(dir, { recursive: true, force: true });
  });

  test("is added with the transient column to an old ledger without losing history", () => {
    const dir = mkdtempSync(join(tmpdir(), "sr-ledger-index-"));
    const path = join(dir, "ledger.db");
    const old = new Database(path, { create: true });
    old.run("CREATE TABLE calls (ts INTEGER NOT NULL, backend TEXT NOT NULL, outcome TEXT NOT NULL, latency_ms INTEGER NOT NULL, cost REAL NOT NULL, query_hash TEXT NOT NULL)");
    old.run("CREATE TABLE cooldowns (backend TEXT PRIMARY KEY, until_ts INTEGER NOT NULL, reason TEXT NOT NULL)");
    old.run("INSERT INTO calls VALUES (1000, 'a', 'hits', 5, 1, 'h')");
    old.run("INSERT INTO calls VALUES (2000, 'b', 'failed', 5, 2, 'h')");
    old.run("INSERT INTO cooldowns VALUES ('b', 3000, 'failed-permanent')");
    old.close();
    expect(indexNames(path)).not.toContain("calls_backend_ts");
    const opened = new Ledger(path);
    expect(indexNames(path)).toContain("calls_backend_ts");
    expect(opened.spentSince("a", 0)).toBe(1);
    expect(opened.cooldown("b", 2000)).toEqual({ backend: "b", untilTs: 3000, reason: "failed-permanent" });
    const legacyWriter = new Database(path);
    try {
      expect(legacyWriter.query("SELECT transient FROM calls ORDER BY ts").values()).toEqual([[null], [null]]);
      legacyWriter.run("INSERT INTO calls (ts, backend, outcome, latency_ms, cost, query_hash) VALUES (4000, 'b', 'failed', 5, 3, 'h')");
    } finally {
      legacyWriter.close();
    }
    opened.record({ ts: 5000, backend: "b", outcome: "failed", transient: true, latencyMs: 5, cost: 1, queryHash: "h" });
    opened.close();
    const reopened = new Ledger(path);
    expect(reopened.spentSince("b", 0)).toBe(6);
    expect(reopened.consecutiveFailures("b")).toBe(3);
    expect(reopened.consecutiveTransientFailures("b")).toBe(1);
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
