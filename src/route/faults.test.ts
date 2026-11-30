import { describe, expect, test } from "bun:test";
import { faultOutcome, parseFaults } from "./faults.ts";

describe("parseFaults", () => {
  test("empty or missing", () => {
    expect(parseFaults(undefined)).toEqual({ ok: true, faults: new Map() });
    expect(parseFaults("  ")).toEqual({ ok: true, faults: new Map() });
  });
  test("several entries", () => {
    expect(parseFaults("you=quota, parallel=failed")).toEqual({
      ok: true,
      faults: new Map([["you", "quota"], ["parallel", "failed"]]),
    });
  });
  test.each(["you", "you=", "=quota", "you=boom", "a=quota=x"])("rejects %p", (text) => {
    expect(parseFaults(text).ok).toBe(false);
  });
});

test("fault outcomes", () => {
  expect(faultOutcome("quota")).toMatchObject({ type: "quota", resumeAt: null });
  expect(faultOutcome("throttled")).toMatchObject({ type: "throttled", retryAfterMs: null });
  expect(faultOutcome("failed")).toMatchObject({ type: "failed", transient: true });
  expect(faultOutcome("empty")).toEqual({ type: "empty" });
});
