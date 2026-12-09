// Two processes share one ledger file (SPEC "Ledger": several processes may share it, WAL mode, short transactions;
// a statement waits at most 250 ms for a lock): their calls and cooldowns interleave without a lost, doubled or torn
// row, the longest cooldown wins across processes, and two processes opening a legacy file migrate it once.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIXTURE = join(import.meta.dir, "two-writers.fixture.ts");
const COUNT = 300;

let home = "";
afterEach(() => {
  if (home !== "") rmSync(home, { recursive: true, force: true });
  home = "";
});

/** Runs the fixture twice at once with a shared start moment; each run's JSON report, in the order given. */
async function twins<T>(argsOf: (twin: number, startAt: number) => string[]): Promise<T[]> {
  // Far enough ahead that both processes are up and waiting before it comes.
  const startAt = Date.now() + 500;
  const runs = [0, 1].map((twin) => Bun.spawn([process.execPath, FIXTURE, ...argsOf(twin, startAt)], { stdout: "pipe", stderr: "pipe" }));
  return Promise.all(
    runs.map(async (run) => {
      const [code, out, err] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);
      if (code !== 0) throw new Error(`fixture exited ${code}: ${err.slice(0, 400)}`);
      return JSON.parse(out) as T;
    }),
  );
}

interface Written {
  calls: number[];
  cooldowns: number[];
  errors: string[];
}

test("two writers interleave: every write that landed is there once, nothing else is, and the longest cooldown wins", async () => {
  home = mkdtempSync(join(tmpdir(), "search-router-two-writers-"));
  const path = join(home, "ledger.db");
  const names = ["first", "second"];
  const reports = await twins<Written>((twin, startAt) => ["write", path, names[twin]!, String(COUNT), String(startAt), String(twin)]);

  const db = new Database(path, { readonly: true });
  try {
    const rows = db.query("SELECT backend, latency_ms AS i, query_hash AS hash FROM calls ORDER BY rowid").all() as { backend: string; i: number; hash: string }[];
    reports.forEach((report, twin) => {
      const name = names[twin]!;
      const mine = rows.filter((r) => r.backend === name);
      expect(mine.map((r) => r.i)).toEqual(report.calls);
      expect(mine.every((r) => r.hash === `${name}-${r.i}`)).toBe(true);
      // The one way a write may give up is the lock wait running out.
      expect(report.errors.filter((code) => code !== "SQLITE_BUSY")).toEqual([]);
      // With statements this short, a lock is never held long: nearly every write of both processes lands.
      expect(report.errors.length).toBeLessThanOrEqual(COUNT / 20);
    });
    expect(rows.length).toBe(reports[0]!.calls.length + reports[1]!.calls.length);
    // The writers took turns: the rows switch between them many times, not once.
    const switches = rows.filter((r, i) => i > 0 && r.backend !== rows[i - 1]!.backend).length;
    expect(switches).toBeGreaterThan(10);

    const longest = Math.max(...reports.flatMap((r) => r.cooldowns));
    const owner = names[longest % 2]!;
    expect(db.query("SELECT backend, until_ts AS untilTs, reason FROM cooldowns").all()).toEqual([{ backend: "shared", untilTs: longest, reason: `${owner}-${longest}` }]);
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  } finally {
    db.close();
  }
}, 30_000);

/** Two processes open the file at `path` at the same moment; both must succeed. */
async function openTogether(path: string, round: number): Promise<void> {
  const reports = await twins<{ ok: boolean; error?: string }>((_twin, startAt) => ["open", path, String(startAt)]);
  expect({ round, reports }).toEqual({ round, reports: [{ ok: true }, { ok: true }] });
}

test("two processes that open a new file at once both succeed: the switch to WAL waits for the other", async () => {
  // A lost race showed in about one round in three on an idle machine and far less often on a busy one; the unit tests
  // of switchToWal in store.test.ts pin the retry itself.
  for (let round = 0; round < 10; round++) {
    home = mkdtempSync(join(tmpdir(), "search-router-two-openers-"));
    await openTogether(join(home, "ledger.db"), round);
    rmSync(home, { recursive: true, force: true });
    home = "";
  }
}, 60_000);

test("two processes that open a legacy file at once both succeed, and it gains the new column once, rows kept", async () => {
  for (let round = 0; round < 4; round++) {
    home = mkdtempSync(join(tmpdir(), "search-router-two-openers-"));
    const path = join(home, "ledger.db");
    // The ledger as it was before failures kept their kind: no `transient` column, rollback journal.
    const legacy = new Database(path, { create: true });
    legacy.run("CREATE TABLE calls (ts INTEGER NOT NULL, backend TEXT NOT NULL, outcome TEXT NOT NULL, latency_ms INTEGER NOT NULL, cost REAL NOT NULL, query_hash TEXT NOT NULL)");
    for (const ts of [1, 2, 3]) legacy.run("INSERT INTO calls VALUES (?, 'you', 'failed', 5, 1, 'h')", [ts]);
    legacy.close();

    await openTogether(path, round);

    const db = new Database(path, { readonly: true });
    try {
      const columns = (db.query("PRAGMA table_info(calls)").all() as { name: string }[]).map((c) => c.name);
      expect(columns.filter((c) => c === "transient")).toEqual(["transient"]);
      expect(db.query("SELECT COUNT(*) AS n, COUNT(transient) AS kinds FROM calls").get()).toEqual({ n: 3, kinds: 0 });
      expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    } finally {
      db.close();
    }
    rmSync(home, { recursive: true, force: true });
    home = "";
  }
}, 30_000);
