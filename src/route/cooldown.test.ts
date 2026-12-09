import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Backend } from "../outcome.ts";
import { Ledger, type CallOutcome } from "../ledger/store.ts";
import { cooldownFor, PERMANENT_FAILURE_MS, REJECTED_STREAK, settleCall, snapshotOrEmpty, THROTTLE_DEFAULT_MS, TRANSIENT_FAILURE_MS, UNKNOWN_QUOTA_MS } from "./cooldown.ts";
import { fake, hit } from "./fakes.ts";

const NOW = Date.parse("2026-11-17T12:00:00Z");
const daily: Backend = fake({ id: "d", budget: { type: "daily", limit: 100 } });
const monthly: Backend = fake({ id: "m", budget: { type: "monthly", limit: 100 } });
const unknown: Backend = fake({ id: "u", budget: { type: "unknown" } });
const unmetered: Backend = fake({ id: "n" });

describe("quota", () => {
  test("resumeAt wins", () => {
    expect(cooldownFor({ type: "quota", resumeAt: NOW + 5000, detail: "" }, daily, NOW, 0)).toEqual({ backend: "d", untilTs: NOW + 5000, reason: "quota" });
  });
  test("daily until the next 00:00 UTC", () => {
    expect(cooldownFor({ type: "quota", resumeAt: null, detail: "" }, daily, NOW, 0)?.untilTs).toBe(Date.parse("2026-11-18T00:00:00Z"));
  });
  test("monthly until the 1st", () => {
    expect(cooldownFor({ type: "quota", resumeAt: null, detail: "" }, monthly, NOW, 0)?.untilTs).toBe(Date.parse("2026-12-01T00:00:00Z"));
  });
  test("unknown and unmetered: 6 hours", () => {
    expect(cooldownFor({ type: "quota", resumeAt: null, detail: "" }, unknown, NOW, 0)?.untilTs).toBe(NOW + UNKNOWN_QUOTA_MS);
    expect(cooldownFor({ type: "quota", resumeAt: null, detail: "" }, unmetered, NOW, 0)?.untilTs).toBe(NOW + 6 * 3_600_000);
  });
  test("paid: 6 hours, like unknown", () => {
    const paid: Backend = fake({ id: "p", budget: { type: "paid", usdPerCall: 0.00075 } });
    expect(cooldownFor({ type: "quota", resumeAt: null, detail: "" }, paid, NOW, 0)?.untilTs).toBe(NOW + UNKNOWN_QUOTA_MS);
    // No balance (HTTP 402) is a permanent failure: an hour, not a window.
    expect(cooldownFor({ type: "failed", transient: false, detail: "HTTP 402" }, paid, NOW, 0)).toEqual({ backend: "p", untilTs: NOW + PERMANENT_FAILURE_MS, reason: "failed-permanent" });
  });
  test("a resumeAt in the past is ignored", () => {
    expect(cooldownFor({ type: "quota", resumeAt: NOW - 1, detail: "" }, daily, NOW, 0)?.untilTs).toBe(Date.parse("2026-11-18T00:00:00Z"));
  });
  test("an out-of-range quota reset cannot put an invalid date in the ledger", () => {
    for (const resumeAt of [1e17, Infinity]) {
      expect(cooldownFor({ type: "quota", resumeAt, detail: "" }, daily, NOW, 0)?.untilTs).toBe(NOW + 31 * 86_400_000);
    }
  });
});

describe("throttled", () => {
  test("retryAfterMs, else 60 s", () => {
    expect(cooldownFor({ type: "throttled", retryAfterMs: 7000, detail: "" }, daily, NOW, 0)).toEqual({ backend: "d", untilTs: NOW + 7000, reason: "throttled" });
    expect(cooldownFor({ type: "throttled", retryAfterMs: null, detail: "" }, daily, NOW, 0)?.untilTs).toBe(NOW + THROTTLE_DEFAULT_MS);
    expect(THROTTLE_DEFAULT_MS).toBe(60_000);
  });
  test("an oversized retryAfterMs is bounded even when the backend did not use the MCP parser", () => {
    for (const retryAfterMs of [1e17, Infinity]) {
      expect(cooldownFor({ type: "throttled", retryAfterMs, detail: "" }, daily, NOW, 0)?.untilTs).toBe(NOW + 31 * 86_400_000);
    }
  });
  test("a negative or NaN retryAfterMs uses the ladder", () => {
    for (const retryAfterMs of [-1, NaN]) {
      expect(cooldownFor({ type: "throttled", retryAfterMs, detail: "" }, daily, NOW, 2)?.untilTs).toBe(NOW + 300_000);
    }
  });
});

describe("throttled in a row", () => {
  const t = { type: "throttled", retryAfterMs: null, detail: "" } as const;
  test("60 s, 5 minutes, 30 minutes, then 6 hours for the fourth and every later one", () => {
    const ms = [1, 2, 3, 4, 5, 9].map((streak) => cooldownFor(t, daily, NOW, streak)!.untilTs - NOW);
    expect(ms).toEqual([60_000, 300_000, 1_800_000, 21_600_000, 21_600_000, 21_600_000]);
  });
  test("a Retry-After beats the ladder", () => {
    expect(cooldownFor({ ...t, retryAfterMs: 9000 }, daily, NOW, 4)?.untilTs).toBe(NOW + 9000);
  });
});

describe("rejected", () => {
  const r = { type: "rejected", detail: "HTTP 404" } as const;
  test("sets no cooldown below five in a row", () => {
    for (const streak of [1, 4]) expect(cooldownFor(r, daily, NOW, streak)).toBeNull();
  });
  test("the fifth in a row counts as one not-transient failure: one hour", () => {
    expect(REJECTED_STREAK).toBe(5);
    for (const streak of [5, 9]) {
      expect(cooldownFor(r, daily, NOW, streak)).toEqual({ backend: "d", untilTs: NOW + PERMANENT_FAILURE_MS, reason: "failed-permanent" });
    }
  });
});

describe("settleCall with the ledger", () => {
  let ledger: Ledger;
  beforeEach(() => {
    ledger = new Ledger(":memory:");
  });
  const call = (outcome: CallOutcome, ts: number) => ({ ts, backend: "d", outcome, latencyMs: 1, cost: 1, queryHash: "h" });
  const rejected = { type: "rejected", detail: "HTTP 400" } as const;
  const throttled = { type: "throttled", retryAfterMs: null, detail: "" } as const;
  const empty = { type: "empty" } as const;
  const DAY = 86_400_000;

  test("a permanent failure ends a transient streak, even after its cooldown expires", () => {
    const transient = { type: "failed", transient: true, detail: "timeout" } as const;
    const permanent = { type: "failed", transient: false, detail: "bad credentials" } as const;
    const resumed = NOW + PERMANENT_FAILURE_MS;
    settleCall(ledger, daily, call("failed", NOW - 1), transient);
    settleCall(ledger, daily, call("failed", NOW), permanent);
    expect(ledger.cooldown("d", NOW)).toEqual({ backend: "d", untilTs: resumed, reason: "failed-permanent" });

    settleCall(ledger, daily, call("failed", resumed), transient);
    settleCall(ledger, daily, call("failed", resumed + 1), transient);
    expect(ledger.cooldown("d", resumed + 1)).toBeNull();
    settleCall(ledger, daily, call("failed", resumed + 2), transient);
    expect(ledger.cooldown("d", resumed + 2)).toEqual({ backend: "d", untilTs: resumed + 2 + TRANSIENT_FAILURE_MS, reason: "failed" });
  });

  test("five rejected in a row write a one-hour cooldown, four do not", () => {
    for (let i = 0; i < 4; i++) settleCall(ledger, daily, call("rejected", NOW + i), rejected);
    expect(ledger.cooldown("d", NOW + 10)).toBeNull();
    settleCall(ledger, daily, call("rejected", NOW + 4), rejected);
    expect(ledger.cooldown("d", NOW + 10)).toEqual({ backend: "d", untilTs: NOW + 4 + PERMANENT_FAILURE_MS, reason: "failed-permanent" });
  });

  test("a hits in between starts the count again", () => {
    for (let i = 0; i < 4; i++) settleCall(ledger, daily, call("rejected", NOW + i), rejected);
    settleCall(ledger, daily, call("hits", NOW + 4), { type: "hits", hits: [hit("d")] });
    settleCall(ledger, daily, call("rejected", NOW + 5), rejected);
    expect(ledger.cooldown("d", NOW + 10)).toBeNull();
  });

  test("content blocks recorded as blocked never feed the rejection count", () => {
    for (let i = 0; i < 6; i++) settleCall(ledger, daily, call("blocked", NOW + i), null);
    settleCall(ledger, daily, call("rejected", NOW + 6), rejected);
    expect(ledger.cooldown("d", NOW + 10)).toBeNull();
    for (let i = 0; i < 3; i++) settleCall(ledger, daily, call("rejected", NOW + 7 + i), rejected);
    settleCall(ledger, daily, call("blocked", NOW + 10), null);
    settleCall(ledger, daily, call("rejected", NOW + 11), rejected);
    expect(ledger.cooldown("d", NOW + 20)).toBeNull();
  });

  test("an empty in between starts the count again", () => {
    for (let i = 0; i < 4; i++) settleCall(ledger, daily, call("rejected", NOW + i), rejected);
    settleCall(ledger, daily, call("empty", NOW + 4), empty);
    settleCall(ledger, daily, call("rejected", NOW + 5), rejected);
    expect(ledger.cooldown("d", NOW + 10)).toBeNull();
  });

  test("throttled, empty, throttled: the second cooldown is 60 s", () => {
    settleCall(ledger, daily, call("throttled", NOW), throttled);
    settleCall(ledger, daily, call("empty", NOW + 1000), empty);
    settleCall(ledger, daily, call("throttled", NOW + 2000), throttled);
    expect(ledger.cooldown("d", NOW + 2000)?.untilTs).toBe(NOW + 2000 + 60_000);
  });

  test("throttled twice in a row is still 5 minutes", () => {
    settleCall(ledger, daily, call("throttled", NOW), throttled);
    settleCall(ledger, daily, call("throttled", NOW + 1000), throttled);
    expect(ledger.cooldown("d", NOW + 1000)?.untilTs).toBe(NOW + 1000 + 300_000);
  });

  test("a throttle 25 hours old does not count", () => {
    settleCall(ledger, daily, call("throttled", NOW - 25 * 3_600_000), throttled);
    settleCall(ledger, daily, call("throttled", NOW), throttled);
    expect(ledger.cooldown("d", NOW)?.untilTs).toBe(NOW + 60_000);
  });

  test("a throttle 23 hours old still counts", () => {
    settleCall(ledger, daily, call("throttled", NOW - 23 * 3_600_000), throttled);
    settleCall(ledger, daily, call("throttled", NOW), throttled);
    expect(ledger.cooldown("d", NOW)?.untilTs).toBe(NOW + 300_000);
    expect(DAY).toBe(24 * 3_600_000);
  });
});

describe("failed", () => {
  test("transient: nothing until the third in a row, then 5 minutes", () => {
    const f = { type: "failed", transient: true, detail: "" } as const;
    expect(cooldownFor(f, daily, NOW, 1)).toBeNull();
    expect(cooldownFor(f, daily, NOW, 2)).toBeNull();
    expect(cooldownFor(f, daily, NOW, 3)).toEqual({ backend: "d", untilTs: NOW + TRANSIENT_FAILURE_MS, reason: "failed" });
    expect(TRANSIENT_FAILURE_MS).toBe(300_000);
  });
  test("not transient: one hour at once", () => {
    expect(cooldownFor({ type: "failed", transient: false, detail: "" }, daily, NOW, 1)).toEqual({
      backend: "d",
      untilTs: NOW + PERMANENT_FAILURE_MS,
      reason: "failed-permanent",
    });
    expect(PERMANENT_FAILURE_MS).toBe(3_600_000);
  });
});

test("hits and empty set nothing", () => {
  expect(cooldownFor({ type: "hits", hits: [hit("d")] }, daily, NOW, 0)).toBeNull();
  expect(cooldownFor({ type: "empty" }, daily, NOW, 0)).toBeNull();
});

describe("reading the ledger never costs the caller a result", () => {
  /** A ledger whose file is closed: every statement on it throws. */
  function brokenLedger(): Ledger {
    const l = new Ledger(":memory:");
    l.close();
    return l;
  }

  test("snapshotOrEmpty gives the ledger's snapshot when it can be read", () => {
    const ledger = new Ledger(":memory:");
    ledger.record({ ts: NOW - 1000, backend: "d", outcome: "hits", latencyMs: 40, cost: 3, queryHash: "h" });
    const snapshot = snapshotOrEmpty(ledger, [daily, unmetered], NOW);
    expect(snapshot).toEqual(ledger.snapshot([daily, unmetered], NOW));
    expect(snapshot["d"]).toMatchObject({ spentInWindow: 3, medianLatencyMs: 40 });
  });

  test("snapshotOrEmpty gives an empty snapshot and one line on stderr when the ledger cannot be read", () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(snapshotOrEmpty(brokenLedger(), [daily], NOW)).toEqual({});
      expect(log).toHaveBeenCalledTimes(1);
      expect(String(log.mock.calls[0]![0])).toContain("could not read state");
    } finally {
      log.mockRestore();
    }
  });

  test("snapshotOrEmpty keeps the state of the other backends when one budget cannot be read: only that one is empty", () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const odd = fake({ id: "odd" });
    Object.defineProperty(odd, "budget", {
      get(): Backend["budget"] {
        throw new Error("unreadable");
      },
    });
    try {
      const snap = snapshotOrEmpty(new Ledger(":memory:"), [odd, daily], NOW);
      expect(Object.keys(snap).sort()).toEqual(["d", "odd"]);
      expect(snap.odd).toEqual({ cooldown: null, spentInWindow: 0, spentToday: 0, medianLatencyMs: null, p90LatencyMs: null, recentCalls: 0, recentMisses: 0 });
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
