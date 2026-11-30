import { describe, expect, test } from "bun:test";
import type { Budget } from "../outcome.ts";
import {
  daysLeft,
  lowOnBudget,
  nextUtcMidnight,
  nextUtcMonth,
  pacedOut,
  remaining,
  shareLeft,
  startOfUtcDay,
  startOfUtcMonth,
  windowEnd,
  windowStart,
} from "./budget.ts";

const t = (iso: string) => Date.parse(iso);
const daily: Budget = { type: "daily", limit: 100 };
const monthly: Budget = { type: "monthly", limit: 300 };

describe("windows", () => {
  test("daily window is the UTC day", () => {
    const now = t("2026-11-17T23:59:59Z");
    expect(windowStart(daily, now)).toBe(t("2026-11-17T00:00:00Z"));
    expect(nextUtcMidnight(now)).toBe(t("2026-11-18T00:00:00Z"));
    expect(startOfUtcDay(now)).toBe(t("2026-11-17T00:00:00Z"));
  });

  test("monthly window is the UTC month, also across a year end", () => {
    const now = t("2026-12-31T23:00:00Z");
    expect(startOfUtcMonth(now)).toBe(t("2026-12-01T00:00:00Z"));
    expect(nextUtcMonth(now)).toBe(t("2027-01-01T00:00:00Z"));
    expect(windowStart(monthly, now)).toBe(t("2026-12-01T00:00:00Z"));
  });

  test("paid has no window, no limit and no schedule", () => {
    const paid: Budget = { type: "paid", usdPerCall: 0.00075 };
    expect(windowStart(paid, 0)).toBeNull();
    expect(windowEnd(paid, 0)).toBeNull();
    expect(remaining(paid, 5)).toBeNull();
    expect(shareLeft(paid, 5)).toBe(1);
    expect(lowOnBudget(paid, 5)).toBe(false);
  });

  test("unmetered and unknown have no window", () => {
    expect(windowStart({ type: "unmetered" }, 0)).toBeNull();
    expect(windowStart({ type: "unknown" }, 0)).toBeNull();
  });

  test("days left counts today", () => {
    expect(daysLeft(monthly, t("2026-11-30T10:00:00Z"))).toBe(1);
    expect(daysLeft(monthly, t("2026-11-01T00:00:00Z"))).toBe(30);
    expect(daysLeft(daily, t("2026-11-01T00:00:00Z"))).toBe(1);
  });
});

describe("remaining and share", () => {
  test("counted budgets", () => {
    expect(remaining(daily, 7)).toBe(93);
    expect(remaining(daily, 130)).toBe(0);
    expect(shareLeft(daily, 25)).toBe(0.75);
  });
  test("uncounted budgets", () => {
    expect(remaining({ type: "unmetered" }, 5)).toBeNull();
    expect(remaining({ type: "unknown" }, 5)).toBeNull();
    expect(shareLeft({ type: "unknown" }, 5)).toBe(1);
  });
});

describe("pacedOut", () => {
  const now = t("2026-11-11T08:00:00Z"); // 20 days left including today
  test("under today's share", () => {
    // 300 left at start of the day / 20 days = 15 a day
    expect(pacedOut(monthly, 0, 14, now)).toBe(false);
  });
  test("at today's share", () => {
    expect(pacedOut(monthly, 15, 15, now)).toBe(true);
  });
  test("spend before today shrinks the share", () => {
    // 100 spent earlier: 200 left / 20 = 10 a day
    expect(pacedOut(monthly, 100 + 9, 9, now)).toBe(false);
    expect(pacedOut(monthly, 100 + 10, 10, now)).toBe(true);
  });
  test("only monthly budgets are paced", () => {
    expect(pacedOut(daily, 99, 99, now)).toBe(false);
  });
});
