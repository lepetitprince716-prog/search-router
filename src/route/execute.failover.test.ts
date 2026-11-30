import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Ledger, type CallRow, type Cooldown } from "../ledger/store.ts";
import type { Kind, Outcome } from "../outcome.ts";
import { McpClient } from "../backends/mcp.ts";
import { execute, type ExecConfig, type ExecInput } from "./execute.ts";
import { fake, hits, REQUEST, type FakeBackend } from "./fakes.ts";

const CONFIG: ExecConfig = { hedgeMs: 5000, callTimeoutMs: 1000, deadlineMs: 2000 };
const NOW = Date.parse("2026-11-17T12:00:00Z");
const throttled: Outcome = { type: "throttled", retryAfterMs: null, detail: "x" };

let ledger: Ledger;
beforeEach(() => {
  ledger = new Ledger(":memory:");
});

function run(backends: FakeBackend[], over: Partial<ExecInput> = {}) {
  return execute({
    backends,
    request: REQUEST,
    kind: "paper" as Kind,
    config: CONFIG,
    ledger,
    snapshot: ledger.snapshot(backends, (over.now ?? Date.now)()),
    faults: new Map(),
    ...over,
  });
}
const types = (r: Awaited<ReturnType<typeof run>>) => r.attempts.map((a) => `${a.backend.id}:${a.outcome.type}`);

describe("specialist failover", () => {
  test("a specialist without hits starts the next specialist and the first general backend together", async () => {
    const s1 = fake({ id: "s1", specialties: ["paper"], general: false, outcome: throttled });
    const s2 = fake({ id: "s2", specialties: ["paper"], general: false, delayMs: 30 });
    const s3 = fake({ id: "s3", specialties: ["paper"], general: false, delayMs: 30 });
    const g1 = fake({ id: "g1", delayMs: 150 });
    const g2 = fake({ id: "g2", delayMs: 150 });
    const r = await run([s1, s2, s3, g1, g2]);
    expect(types(r)).toEqual(["s1:throttled", "s2:hits", "g1:aborted"]);
    expect(g1.calls).toBe(1);
    expect(s3.calls).toBe(0);
    expect(g2.calls).toBe(0);
    expect(r.attempts.map((a) => a.hedged)).toEqual([false, false, false]);
  });

  test("with no other specialist the first general backend alone is started", async () => {
    const s1 = fake({ id: "s1", specialties: ["paper"], general: false, outcome: { type: "empty" } });
    const g1 = fake({ id: "g1" });
    const g2 = fake({ id: "g2" });
    const r = await run([s1, g1, g2]);
    expect(types(r)).toEqual(["s1:empty", "g1:hits"]);
    expect(g2.calls).toBe(0);
  });

  test("a general backend that ends without hits starts one backend, not two", async () => {
    const g1 = fake({ id: "g1", outcome: { type: "empty" } });
    const g2 = fake({ id: "g2", outcome: { type: "empty" } });
    const g3 = fake({ id: "g3" });
    const r = await run([g1, g2, g3], { kind: "other" });
    expect(types(r)).toEqual(["g1:empty", "g2:empty", "g3:hits"]);
  });

  test("while one call is still running no new start is made", async () => {
    const s1 = fake({ id: "s1", specialties: ["paper"], general: false, outcome: throttled });
    const s2 = fake({ id: "s2", specialties: ["paper"], general: false, delayMs: 60 });
    const g1 = fake({ id: "g1", delayMs: 5, outcome: { type: "empty" } });
    const g2 = fake({ id: "g2" });
    const r = await run([s1, s2, g1, g2]);
    expect(types(r)).toEqual(["s1:throttled", "s2:hits", "g1:empty"]);
    expect(g2.calls).toBe(0);
  });
});

describe("low-budget general backend in the specialist pair", () => {
  const daily = { type: "daily", limit: 100 } as const;
  function spend(id: string, spent: number): void {
    ledger.record({ ts: Date.now(), backend: id, outcome: "hits", latencyMs: 1, cost: spent, queryHash: "s" });
  }

  test("is left out of the pair; the next general backend with allowance starts instead", async () => {
    spend("low", 85);
    const s1 = fake({ id: "s1", specialties: ["paper"], general: false, outcome: throttled });
    const s2 = fake({ id: "s2", specialties: ["paper"], general: false, delayMs: 60 });
    const low = fake({ id: "low", budget: daily });
    const g2 = fake({ id: "g2" });
    const r = await run([s1, s2, low, g2]);
    expect(types(r)).toEqual(["s1:throttled", "s2:aborted", "g2:hits"]);
    expect(low.calls).toBe(0);
  });

  test("with no other general backend it waits until the specialists have all ended, then starts", async () => {
    spend("low", 85);
    const s1 = fake({ id: "s1", specialties: ["paper"], general: false, outcome: throttled });
    const s2 = fake({ id: "s2", specialties: ["paper"], general: false, delayMs: 60, outcome: { type: "empty" } });
    const low = fake({ id: "low", budget: daily });
    const r = await run([s1, s2, low]);
    expect(types(r)).toEqual(["s1:throttled", "s2:empty", "low:hits"]);
    expect(r.attempts.map((a) => a.hedged)).toEqual([false, false, false]);
  });

  test("a general backend with exactly 20% left still starts in the pair", async () => {
    spend("edge", 80);
    const s1 = fake({ id: "s1", specialties: ["paper"], general: false, outcome: throttled });
    const s2 = fake({ id: "s2", specialties: ["paper"], general: false, delayMs: 60 });
    const edge = fake({ id: "edge", budget: daily });
    const r = await run([s1, s2, edge]);
    expect(types(r)).toEqual(["s1:throttled", "s2:aborted", "edge:hits"]);
  });
});

describe("a backend whose session start is refused", () => {
  test("initialize answered 404: failed, not transient, one hour of cooldown", async () => {
    const client = new McpClient({ url: "https://x.test", session: true, fetchImpl: (async () => new Response("gone", { status: 404 })) as unknown as typeof fetch });
    const a = fake({ id: "a" });
    a.search = async () => {
      a.calls++;
      const result = await client.callTool("t", {});
      if (result.type === "ok") return { type: "empty" };
      return result;
    };
    const b = fake({ id: "b" });
    const r = await run([a, b], { kind: "other", now: () => NOW });
    expect(types(r)).toEqual(["a:failed", "b:hits"]);
    expect(r.attempts[0]!.outcome).toMatchObject({ type: "failed", transient: false });
    expect(ledger.cooldown("a", NOW + 1000)?.untilTs).toBe(NOW + 3_600_000);
  });
});

describe("rejected", () => {
  test("moves on like a failure and sets no cooldown", async () => {
    const a = fake({ id: "a", outcome: { type: "rejected", detail: "HTTP 400" } });
    const b = fake({ id: "b" });
    const r = await run([a, b], { kind: "other" });
    expect(types(r)).toEqual(["a:rejected", "b:hits"]);
    expect(ledger.cooldown("a", Date.now())).toBeNull();
    expect(ledger.summary(0).find((row) => row.backend === "a")?.outcome).toBe("rejected");
  });

  test("it does not count toward the transient failure streak", async () => {
    for (let i = 0; i < 4; i++) await run([fake({ id: "a", outcome: { type: "rejected", detail: "x" } })]);
    expect(ledger.cooldown("a", Date.now())).toBeNull();
  });
});

describe("a failing ledger never costs the caller a result", () => {
  let log: ReturnType<typeof spyOn>;
  beforeEach(() => {
    log = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => log.mockRestore());

  test("record throwing: the search still returns hits and logs to stderr", async () => {
    ledger.record = (_call: CallRow) => {
      throw new Error("SQLITE_BUSY");
    };
    const r = await run([fake({ id: "a" })]);
    expect(r.winner?.id).toBe("a");
    expect(r.arrivals).toHaveLength(2);
    expect(log).toHaveBeenCalled();
  });

  test("record throwing on a failure still fails over to the next backend", async () => {
    ledger.record = () => {
      throw new Error("SQLITE_BUSY");
    };
    const r = await run([fake({ id: "a", outcome: throttled }), fake({ id: "b" })], { kind: "other" });
    expect(types(r)).toEqual(["a:throttled", "b:hits"]);
  });

  test("setCooldown throwing does not stop the failover either", async () => {
    ledger.setCooldown = (_c: Cooldown) => {
      throw new Error("SQLITE_BUSY");
    };
    const r = await run([fake({ id: "a", outcome: throttled }), fake({ id: "b" })], { kind: "other" });
    expect(r.winner?.id).toBe("b");
  });
});

describe("throttle ladder", () => {
  const cooldownMs = (): number => ledger.cooldown("a", NOW)!.untilTs - NOW;
  const throttle = () => run([fake({ id: "a", outcome: throttled })], { kind: "other", now: () => NOW });

  test("60 s, 5 minutes, 30 minutes, 6 hours, then it stays at 6 hours", async () => {
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) {
      await throttle();
      seen.push(cooldownMs());
    }
    expect(seen).toEqual([60_000, 300_000, 1_800_000, 21_600_000, 21_600_000]);
  });

  test("hits reset the ladder", async () => {
    for (let i = 0; i < 3; i++) await throttle();
    const later = NOW + 7 * 3_600_000;
    await run([fake({ id: "a" })], { kind: "other", now: () => later });
    await run([fake({ id: "a", outcome: throttled })], { kind: "other", now: () => later });
    expect(ledger.cooldown("a", later)!.untilTs - later).toBe(60_000);
  });

  test("a Retry-After from the backend is used as given", async () => {
    await run([fake({ id: "a", outcome: { type: "throttled", retryAfterMs: 7000, detail: "x" } })], { kind: "other", now: () => NOW });
    expect(cooldownMs()).toBe(7000);
  });
});

test("verify keeps working with failing specialists", async () => {
  const a = fake({ id: "a", family: "fa" });
  const b = fake({ id: "b", family: "fb", outcome: hits("b", 1) });
  const r = await run([a, b], { kind: "other", request: { ...REQUEST, need: "verify" } });
  expect(types(r).sort()).toEqual(["a:hits", "b:hits"]);
});
