import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRUNE_EVERY_MS, RETENTION_DAYS, RETENTION_MS, startRetention } from "./retention.ts";
import { Ledger } from "./store.ts";

const NOW = Date.parse("2026-11-17T12:00:00Z");
const DAY = 86_400_000;

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function fakeLedger(): { ledger: Ledger; cutoffs: number[] } {
  const cutoffs: number[] = [];
  const ledger = { pruneCallsBefore: (before: number) => void cutoffs.push(before) } as unknown as Ledger;
  return { ledger, cutoffs };
}

describe("retention", () => {
  test("keeps 62 days and prunes once a day", () => {
    expect(RETENTION_DAYS).toBe(62);
    expect(RETENTION_MS).toBe(62 * DAY);
    expect(PRUNE_EVERY_MS).toBe(DAY);
  });

  test("prunes at once, with the cutoff 62 days before the injected clock", () => {
    const { ledger, cutoffs } = fakeLedger();
    stops.push(startRetention(ledger, { now: () => NOW }));
    expect(cutoffs).toEqual([NOW - 62 * DAY]);
  });

  test("schedules the next prunes once a day, on a timer that does not keep the process alive, with the clock read each time", () => {
    const timers: { callback: () => void; delay: number; unref: boolean; cleared: boolean }[] = [];
    const set = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void, delay: number) => {
      const timer = { callback, delay, unref: false, cleared: false };
      timers.push(timer);
      return { unref: () => void (timer.unref = true), [Symbol.toPrimitive]: () => timers.length - 1 };
    }) as never);
    const clear = spyOn(globalThis, "clearInterval").mockImplementation(((handle: { [Symbol.toPrimitive]: () => number }) => {
      timers[handle[Symbol.toPrimitive]()]!.cleared = true;
    }) as never);
    try {
      let now = NOW;
      const { ledger, cutoffs } = fakeLedger();
      const stop = startRetention(ledger, { now: () => now });
      expect(timers.length).toBe(1);
      expect(timers[0]!.delay).toBe(DAY);
      expect(timers[0]!.unref).toBe(true);
      expect(cutoffs.length).toBe(1);
      now += DAY;
      timers[0]!.callback();
      now += DAY;
      timers[0]!.callback();
      expect(cutoffs).toEqual([NOW - 62 * DAY, NOW - 61 * DAY, NOW - 60 * DAY]);
      stop();
      expect(timers[0]!.cleared).toBe(true);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });

  test("a prune that fails is logged and never reaches the caller or the timer", () => {
    const failing = { pruneCallsBefore: () => { throw new Error("database is locked"); } } as unknown as Ledger;
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      let stop = () => {};
      expect(() => void (stop = startRetention(failing, { now: () => NOW }))).not.toThrow();
      stops.push(stop);
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0]![0])).toContain("could not prune");
    } finally {
      error.mockRestore();
    }
  });

  test("on a real ledger file: old calls go at start and again on the timer, recent ones stay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "search-router-retention-"));
    const ledger = new Ledger(join(dir, "ledger.db"));
    try {
      const row = (ageDays: number) => ({ ts: NOW - ageDays * DAY, backend: "you" as const, outcome: "hits" as const, latencyMs: 5, cost: 0, queryHash: "h" });
      ledger.record(row(63));
      ledger.record(row(62.5));
      ledger.record(row(61));
      ledger.record(row(1));
      const count = () => ledger.summary(0).reduce((n, r) => n + r.calls, 0);
      let now = NOW;
      stops.push(startRetention(ledger, { now: () => now, everyMs: 20 }));
      expect(count()).toBe(2);
      // the clock moves two days on: what was 61 days old is now past the limit
      now = NOW + 2 * DAY;
      for (let i = 0; i < 100 && count() > 1; i++) await Bun.sleep(20);
      expect(count()).toBe(1);
    } finally {
      stops.splice(0).forEach((stop) => stop());
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
