// The ledger fails one access at a time, then every access at once (SPEC "Execution": a ledger write that fails is
// logged to stderr and the search goes on; a snapshot that fails gives an empty one). Over a search and a page read
// that each touch the ledger a dozen times: the caller's answer never changes, every failed access is one line on
// stderr, and a failed access costs only what it guards: the row it was writing, or the cooldown it was deciding.
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { Ledger } from "../ledger/store.ts";
import type { Outcome, ReadOutcome } from "../outcome.ts";
import { readWith } from "../read/read.ts";
import type { Reader } from "../read/reader.ts";
import { fake, hits, REQUEST } from "./fakes.ts";
import { search } from "./search.ts";

interface Access {
  method: string;
  /** The backend the access is about; `*` for a look at every backend. */
  backend: string;
}

/** A ledger whose accesses are counted, and whose chosen ones throw before they reach the database. */
function faulty(inner: Ledger, fails: (index: number) => boolean): { ledger: Ledger; accesses: Access[] } {
  const accesses: Access[] = [];
  const ledger = new Proxy(inner, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || prop === "close") return value;
      return (...args: unknown[]) => {
        const first = args[0];
        const backend = typeof first === "string" ? first : typeof first === "object" && first !== null && "backend" in first ? String(first.backend) : "*";
        const index = accesses.push({ method: String(prop), backend }) - 1;
        if (fails(index)) throw new Error(`disk I/O error (injected into ${String(prop)})`);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { ledger, accesses };
}

/** What the ledger holds after a run: calls by backend and outcome, and which backends rest for which reason. */
function contents(ledger: Ledger): { calls: string[]; cooldowns: string[] } {
  return {
    calls: ledger.summary(0).flatMap((row) => Array.from({ length: row.calls }, () => `${row.backend}:${row.outcome}`)).sort(),
    cooldowns: ledger.cooldowns(0).map((c) => `${c.backend}:${c.reason}`).sort(),
  };
}

/** Accesses that decide a cooldown inside `settleCall`: when one fails, that call sets no cooldown. */
const COOLDOWN_STEP = new Set(["consecutiveFailures", "consecutiveTransientFailures", "consecutiveRejections", "throttleRun", "setCooldown"]);

/** The ledger's contents after a run whose access `failed` threw, from the contents of the run where none did. */
function withoutFailed(baseline: { calls: string[]; cooldowns: string[] }, failed: Access): { calls: string[]; cooldowns: string[] } {
  const calls = [...baseline.calls];
  if (failed.method === "record") calls.splice(calls.findIndex((c) => c.startsWith(`${failed.backend}:`)), 1);
  const cooldowns = COOLDOWN_STEP.has(failed.method) ? baseline.cooldowns.filter((c) => !c.startsWith(`${failed.backend}:`)) : baseline.cooldowns;
  return { calls, cooldowns };
}

let stderr: Mock<typeof console.error>;
beforeEach(() => {
  stderr = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  stderr.mockRestore();
});
const ledgerLines = () => stderr.mock.calls.map((args) => String(args[0])).filter((line) => line.startsWith("ledger:"));

interface Run<A> {
  answer: A;
  accesses: Access[];
  contents: { calls: string[]; cooldowns: string[] };
  lines: string[];
}

async function sweep<A>(run: (ledger: Ledger) => Promise<A>): Promise<{ baseline: Run<A>; faulted: (Run<A> & { failed: Access })[]; all: Run<A> }> {
  const once = async (fails: (index: number) => boolean): Promise<Run<A>> => {
    stderr.mockClear();
    const inner = new Ledger(":memory:");
    try {
      const { ledger, accesses } = faulty(inner, fails);
      const answer = await run(ledger);
      return { answer, accesses, contents: contents(inner), lines: ledgerLines() };
    } finally {
      inner.close();
    }
  };
  const baseline = await once(() => false);
  const faulted: (Run<A> & { failed: Access })[] = [];
  for (let k = 0; k < baseline.accesses.length; k++) {
    const result = await once((index) => index === k);
    faulted.push({ ...result, failed: result.accesses[k]! });
  }
  return { baseline, faulted, all: await once(() => true) };
}

describe("a search whose ledger fails", () => {
  // `a` fails (no cooldown yet), `b` is throttled (a cooldown), `c` answers: each settles its call in the ledger.
  const backends = () => [
    fake({ id: "a", outcome: { type: "failed", transient: true, detail: "upstream 503" } }),
    fake({ id: "b", outcome: { type: "throttled", retryAfterMs: 30_000, detail: "slow down" } }),
    fake({ id: "c", outcome: hits("c", 3) }),
  ];
  const run = async (ledger: Ledger) => {
    const response = await search(REQUEST, { backends: backends(), ledger, faults: new Map(), config: { hedgeMs: null, callTimeoutMs: 2000, deadlineMs: 5000 } });
    return { verdict: response.verdict, urls: response.hits.map((h) => h.url), asked: response.coverage.asked.map((a) => `${a.backend}:${a.outcome}`) };
  };

  test("one access at a time: the same answer, one line on stderr, and every other write lands", async () => {
    const { baseline, faulted } = await sweep(run);
    expect(baseline.answer).toEqual({ verdict: "answered", urls: ["https://c.example.com/1", "https://c.example.com/2", "https://c.example.com/3"], asked: ["a:failed", "b:throttled", "c:hits"] });
    expect(baseline.contents).toEqual({ calls: ["a:failed", "b:throttled", "c:hits"], cooldowns: ["b:throttled"] });
    expect(baseline.lines).toEqual([]);
    // Every kind of access a search makes is among those that fail: the snapshot, the three writes and the cooldown steps.
    expect(new Set(baseline.accesses.map((a) => a.method))).toEqual(new Set(["snapshot", "record", "consecutiveTransientFailures", "throttleRun", "setCooldown"]));
    for (const run of faulted) {
      expect({ failed: run.failed, answer: run.answer }).toEqual({ failed: run.failed, answer: baseline.answer });
      expect({ failed: run.failed, lines: run.lines.length }).toEqual({ failed: run.failed, lines: 1 });
      expect({ failed: run.failed, contents: run.contents }).toEqual({ failed: run.failed, contents: withoutFailed(baseline.contents, run.failed) });
    }
  });

  test("every access at once: the same answer, nothing written, one line on stderr per failed access", async () => {
    const { baseline, all } = await sweep(run);
    expect(all.answer).toEqual(baseline.answer);
    expect(all.contents).toEqual({ calls: [], cooldowns: [] });
    expect(all.lines.length).toBe(all.accesses.length);
  });
});

describe("a page read whose ledger fails", () => {
  const reader = (id: string, outcome: ReadOutcome): Reader => ({ id, budget: { type: "unmetered" }, read: async () => outcome });
  const page: ReadOutcome = { type: "page", page: { url: "https://example.com/", title: "Example", text: "Example text.", backend: "r3" } };
  const readers = () => [
    reader("r1", { type: "failed", transient: true, detail: "upstream 503" }),
    reader("r2", { type: "throttled", retryAfterMs: 30_000, detail: "slow down" } satisfies Outcome),
    reader("r3", page),
  ];
  const run = async (ledger: Ledger) => {
    const response = await readWith("https://example.com/", undefined, { readers: readers(), ledger, faults: new Map(), config: { hedgeMs: null, callTimeoutMs: 2000, deadlineMs: 5000 } });
    return { verdict: response.verdict, text: response.page?.text ?? null, asked: response.asked.map((a) => `${a.backend}:${a.outcome}`) };
  };

  test("one access at a time: the same page, one line on stderr, and every other write lands", async () => {
    const { baseline, faulted } = await sweep(run);
    expect(baseline.answer).toEqual({ verdict: "read", text: "Example text.", asked: ["r1:failed", "r2:throttled", "r3:page"] });
    expect(baseline.contents).toEqual({ calls: ["r1:failed", "r2:throttled", "r3:hits"], cooldowns: ["r2:throttled"] });
    expect(new Set(baseline.accesses.map((a) => a.method))).toEqual(new Set(["snapshot", "record", "consecutiveTransientFailures", "throttleRun", "setCooldown"]));
    for (const run of faulted) {
      expect({ failed: run.failed, answer: run.answer }).toEqual({ failed: run.failed, answer: baseline.answer });
      expect({ failed: run.failed, lines: run.lines.length }).toEqual({ failed: run.failed, lines: 1 });
      expect({ failed: run.failed, contents: run.contents }).toEqual({ failed: run.failed, contents: withoutFailed(baseline.contents, run.failed) });
    }
  });

  test("every access at once: the same page, nothing written, one line on stderr per failed access", async () => {
    const { baseline, all } = await sweep(run);
    expect(all.answer).toEqual(baseline.answer);
    expect(all.contents).toEqual({ calls: [], cooldowns: [] });
    expect(all.lines.length).toBe(all.accesses.length);
  });
});
