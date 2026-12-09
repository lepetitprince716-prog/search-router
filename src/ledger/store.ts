import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { BackendId, Metered } from "../outcome.ts";
import { remaining, startOfUtcDay, windowStart } from "./budget.ts";

/**
 * `blocked`: a decision provider refused the text for its content. It sets no cooldown and ends every streak.
 * `busy`: the service had no room for the call (an upstream pool shared by every caller was full). It sets no
 * cooldown and is not a throttle, so it never lengthens a later throttle's wait.
 */
export type CallOutcome = "hits" | "empty" | "quota" | "throttled" | "rejected" | "failed" | "aborted" | "blocked" | "busy";

export interface CallRow {
  ts: number;
  backend: BackendId;
  outcome: CallOutcome;
  latencyMs: number;
  cost: number;
  queryHash: string;
  /** For `failed` only. Missing on rows written before this flag was recorded. */
  transient?: boolean;
}

export interface Cooldown {
  backend: BackendId;
  untilTs: number;
  reason: string;
}

/** What `plan` needs to know about one backend. Plain data, so `plan` stays pure. */
export interface BackendState {
  cooldown: Cooldown | null;
  spentInWindow: number;
  spentToday: number;
  medianLatencyMs: number | null;
  /** 90th percentile of the same calls; `null` with fewer than `P90_MIN_SAMPLES` of them. */
  p90LatencyMs: number | null;
  /** The newest calls that were not aborted, at most `RECENT_SAMPLE`, and how many of them ended without hits. */
  recentCalls: number;
  recentMisses: number;
}

export type LedgerSnapshot = Readonly<Record<BackendId, BackendState>>;

/** A backend the ledger knows nothing about: no cooldown, no spend, no latency. */
export const NO_STATE: BackendState = { cooldown: null, spentInWindow: 0, spentToday: 0, medianLatencyMs: null, p90LatencyMs: null, recentCalls: 0, recentMisses: 0 };

export const LATENCY_SAMPLE = 20;

/** How many of a backend's newest calls its miss rate is read from (SPEC "Fan-out"). */
export const RECENT_SAMPLE = 20;

/** The 90th percentile of fewer calls than this is only the slowest one: it is not reported. */
export const P90_MIN_SAMPLES = 8;

/** Throttles older than this do not count toward the cooldown ladder. */
export const THROTTLE_RUN_WINDOW_MS = 86_400_000;

/** `throttleRun` reads at most this many calls: the cooldown ladder has four steps, so a longer run says nothing more. */
export const THROTTLE_RUN_ROWS = 50;

/**
 * How long one ledger statement may wait for a lock once the ledger is open. The ledger runs on the event loop of a
 * process that answers searches, so a lock another process holds must cost a search a quarter of a second at most:
 * a failed write is logged and the search goes on (SPEC "Ledger"). Opening the file may wait longer (`OPEN_BUSY_MS`).
 */
export const BUSY_TIMEOUT_MS = 250;
const OPEN_BUSY_MS = 3000;

/**
 * The statements the per-backend questions use. Each one is served by the `(backend, ts)` index and ends in a LIMIT or
 * a range, so what it reads does not grow with the ledger.
 */
export const QUERIES = {
  consecutive: "SELECT outcome, transient FROM calls WHERE backend = ? AND outcome != 'aborted' ORDER BY ts DESC, rowid DESC LIMIT 10",
  throttleRun: `SELECT outcome FROM calls
     WHERE backend = ? AND ts >= ? AND outcome IN ('throttled', 'hits', 'empty')
     ORDER BY ts DESC, rowid DESC LIMIT ${THROTTLE_RUN_ROWS}`,
  latency: "SELECT latency_ms AS latency FROM calls WHERE backend = ? AND outcome = 'hits' ORDER BY ts DESC, rowid DESC LIMIT ?",
  recent: "SELECT outcome FROM calls WHERE backend = ? AND outcome != 'aborted' ORDER BY ts DESC, rowid DESC LIMIT ?",
} as const;

export function hashQuery(query: string): string {
  return createHash("sha256").update(query.trim().toLowerCase()).digest("hex").slice(0, 16);
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Nearest-rank percentile (`p` in 0..1): the smallest value with at least that share of the values at or below it. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

/**
 * Two processes switching the same file to WAL at once both hold a read lock and want the exclusive one; SQLite sees
 * that waiting could deadlock and answers SQLITE_BUSY at once, without the busy handler. The switch is retried for as
 * long as opening may wait.
 */
export function switchToWal(db: { run(sql: string): unknown }): void {
  const giveUpAt = Date.now() + OPEN_BUSY_MS;
  for (;;) {
    try {
      db.run("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      const busy = error instanceof Error && "code" in error && error.code === "SQLITE_BUSY";
      if (!busy || Date.now() >= giveUpAt) throw error;
      Bun.sleepSync(5 + Math.random() * 20);
    }
  }
}

/**
 * The ledger of a process that answers searches and reads. A file that cannot be opened (not a database, a folder that
 * cannot be written, a lock held past the wait) gives an empty ledger in memory and one line on stderr, and the process
 * answers as usual: accounting never costs the caller a result (SPEC "Execution"). The file is left as it is.
 */
export function openLedger(path: string): Ledger {
  try {
    return new Ledger(path);
  } catch (error) {
    console.error(`ledger: could not open ${path}, answering without it: ${String(error).slice(0, 160)}`);
    return new Ledger(":memory:");
  }
}

export class Ledger {
  private readonly db: Database;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    // The long timeout comes first: switching to WAL needs a lock another process may hold.
    this.db.run(`PRAGMA busy_timeout = ${OPEN_BUSY_MS}`);
    switchToWal(this.db);
    this.db.run(`CREATE TABLE IF NOT EXISTS calls (
      ts INTEGER NOT NULL,
      backend TEXT NOT NULL,
      outcome TEXT NOT NULL,
      latency_ms INTEGER NOT NULL,
      cost REAL NOT NULL,
      query_hash TEXT NOT NULL,
      transient INTEGER
    )`);
    const hasTransient = () => (this.db.query("PRAGMA table_info(calls)").all() as { name: string }[]).some((column) => column.name === "transient");
    if (!hasTransient()) {
      // Recheck under a write lock: another process may be opening the same legacy file.
      this.db.transaction(() => {
        if (!hasTransient()) this.db.run("ALTER TABLE calls ADD COLUMN transient INTEGER");
      }).immediate();
    }
    this.db.run("CREATE INDEX IF NOT EXISTS calls_backend_ts ON calls (backend, ts)");
    this.db.run("CREATE INDEX IF NOT EXISTS calls_ts ON calls (ts)");
    this.db.run(`CREATE TABLE IF NOT EXISTS cooldowns (
      backend TEXT PRIMARY KEY,
      until_ts INTEGER NOT NULL,
      reason TEXT NOT NULL
    )`);
    this.db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }

  close(): void {
    this.db.close();
  }

  record(call: CallRow): void {
    const transient = call.outcome === "failed" && call.transient !== undefined ? Number(call.transient) : null;
    this.db
      .query("INSERT INTO calls (ts, backend, outcome, latency_ms, cost, query_hash, transient) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(call.ts, call.backend, call.outcome, Math.round(call.latencyMs), call.cost, call.queryHash, transient);
  }

  setCooldown(cooldown: Cooldown): void {
    this.db
      .query(
        // A cooldown is never shortened by a later, shorter one: the reason follows the longer end.
        `INSERT INTO cooldowns (backend, until_ts, reason) VALUES (?, ?, ?)
         ON CONFLICT(backend) DO UPDATE SET
           reason = CASE WHEN excluded.until_ts >= until_ts THEN excluded.reason ELSE reason END,
           until_ts = MAX(until_ts, excluded.until_ts)`,
      )
      .run(cooldown.backend, cooldown.untilTs, cooldown.reason);
  }

  /** The cooldown if it is still running at `now`. */
  cooldown(backend: BackendId, now: number): Cooldown | null {
    const row = this.db
      .query("SELECT backend, until_ts AS untilTs, reason FROM cooldowns WHERE backend = ?")
      .get(backend) as Cooldown | null;
    return row !== null && row.untilTs > now ? row : null;
  }

  /** Consecutive `failed` calls of any kind, newest first. Aborted calls are ignored. */
  consecutiveFailures(backend: BackendId): number {
    return this.consecutive(backend, "failed");
  }

  /** Only known transient failures count. A permanent or unclassified failure ends this streak. */
  consecutiveTransientFailures(backend: BackendId): number {
    return this.consecutive(backend, "failed", true);
  }

  /** Consecutive `rejected` calls, newest first; any other outcome except `aborted` ends the count. */
  consecutiveRejections(backend: BackendId): number {
    return this.consecutive(backend, "rejected");
  }

  private consecutive(backend: BackendId, outcome: CallOutcome, transientOnly = false): number {
    const rows = this.db.query(QUERIES.consecutive).all(backend) as { outcome: string; transient: number | null }[];
    let n = 0;
    for (const row of rows) {
      if (row.outcome !== outcome || (transientOnly && row.transient !== 1)) break;
      n++;
    }
    return n;
  }

  /**
   * `throttled` calls in the current run: after the last call the backend answered (`hits` or `empty`), and no
   * older than 24 hours at `now`. Failures and aborted calls do not end a run. At most `THROTTLE_RUN_ROWS` are counted.
   */
  throttleRun(backend: BackendId, now: number): number {
    const rows = this.db.query(QUERIES.throttleRun).all(backend, now - THROTTLE_RUN_WINDOW_MS) as { outcome: string }[];
    let n = 0;
    for (const row of rows) {
      if (row.outcome !== "throttled") break;
      n++;
    }
    return n;
  }

  spentSince(backend: BackendId, since: number): number {
    const row = this.db
      .query("SELECT COALESCE(SUM(cost), 0) AS spent FROM calls WHERE backend = ? AND ts >= ?")
      .get(backend, since) as { spent: number };
    return row.spent;
  }

  callsSince(backend: BackendId, since: number): number {
    const row = this.db.query("SELECT COUNT(*) AS calls FROM calls WHERE backend = ? AND ts >= ?").get(backend, since) as { calls: number };
    return row.calls;
  }

  /** The newest call of `backend`, or null when it has none. */
  lastCall(backend: BackendId): { ts: number; outcome: CallOutcome } | null {
    return this.db
      .query("SELECT ts, outcome FROM calls WHERE backend = ? ORDER BY ts DESC, rowid DESC LIMIT 1")
      .get(backend) as { ts: number; outcome: CallOutcome } | null;
  }

  /** Median, and with `P90_MIN_SAMPLES` or more also the 90th percentile, of the last 20 calls that returned hits: one query. */
  latency(backend: BackendId): Pick<BackendState, "medianLatencyMs" | "p90LatencyMs"> {
    const rows = this.db.query(QUERIES.latency).all(backend, LATENCY_SAMPLE) as { latency: number }[];
    const latencies = rows.map((r) => r.latency);
    return { medianLatencyMs: median(latencies), p90LatencyMs: latencies.length < P90_MIN_SAMPLES ? null : percentile(latencies, 0.9) };
  }

  /** Of the newest `RECENT_SAMPLE` calls that were not aborted: how many there are and how many ended without hits. */
  recent(backend: BackendId): Pick<BackendState, "recentCalls" | "recentMisses"> {
    const rows = this.db.query(QUERIES.recent).all(backend, RECENT_SAMPLE) as { outcome: string }[];
    return { recentCalls: rows.length, recentMisses: rows.filter((r) => r.outcome !== "hits").length };
  }

  stateOf(backend: Metered, now: number): BackendState {
    const start = windowStart(backend.budget, now);
    const shared = backend.sharedWith ?? [];
    const ids = shared.length === 0 ? [backend.id] : [backend.id, ...shared];
    let spentInWindow = 0;
    let spentToday = 0;
    const todayStart = startOfUtcDay(now);
    for (const id of ids) {
      if (start !== null) spentInWindow += this.spentSince(id, start);
      spentToday += this.spentSince(id, todayStart);
    }
    let cooldown = this.cooldown(backend.id, now);
    for (const id of shared) {
      const peer = this.cooldown(id, now);
      if (peer !== null && peer.reason === "quota" && (cooldown === null || peer.untilTs > cooldown.untilTs)) {
        cooldown = peer;
      }
    }
    return {
      cooldown,
      spentInWindow,
      spentToday,
      ...this.latency(backend.id),
      ...this.recent(backend.id),
    };
  }

  /**
   * One state per backend, built backend by backend: one whose `budget` cannot be read gets `NO_STATE` plus its
   * cooldown (read by id, it needs no budget), so the damage stays with that backend (SPEC "Execution"). A failing
   * SQL statement throws out of here and leaves the caller with no snapshot at all.
   */
  snapshot(backends: readonly Metered[], now: number): LedgerSnapshot {
    const out: Record<BackendId, BackendState> = {};
    for (const b of backends) {
      try {
        windowStart(b.budget, now);
      } catch {
        out[b.id] = { ...NO_STATE, cooldown: this.cooldown(b.id, now) };
        continue;
      }
      out[b.id] = this.stateOf(b, now);
    }
    return out;
  }

  budgetLeft(backend: Metered, now: number): number | null {
    return remaining(backend.budget, this.stateOf(backend, now).spentInWindow);
  }

  /** Deletes the calls older than `before` and returns how many went. Looks first, so a ledger with nothing old takes no write lock. */
  pruneCallsBefore(before: number): number {
    if (this.db.query("SELECT 1 FROM calls WHERE ts < ? LIMIT 1").get(before) === null) return 0;
    return this.db.query("DELETE FROM calls WHERE ts < ?").run(before).changes;
  }

  /** Call counts per backend and outcome, with cost, since `since`. */
  summary(since: number): { backend: BackendId; outcome: string; calls: number; cost: number }[] {
    return this.db
      .query(
        `SELECT backend, outcome, COUNT(*) AS calls, SUM(cost) AS cost
         FROM calls WHERE ts >= ? GROUP BY backend, outcome ORDER BY backend, outcome`,
      )
      .all(since) as { backend: BackendId; outcome: string; calls: number; cost: number }[];
  }

  cooldowns(now: number): Cooldown[] {
    return this.db
      .query("SELECT backend, until_ts AS untilTs, reason FROM cooldowns WHERE until_ts > ? ORDER BY backend")
      .all(now) as Cooldown[];
  }
}
