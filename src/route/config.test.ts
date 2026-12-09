import { describe, expect, test } from "bun:test";
import { parseExecConfig, parsePaid } from "./config.ts";

describe("parseExecConfig", () => {
  test("defaults", () => {
    expect(parseExecConfig({})).toEqual({ ok: true, config: { hedgeMs: null, callTimeoutMs: 8000, deadlineMs: 10_000 } });
  });
  test("SEARCH_ROUTER_HEDGE_MS fixes the hedge delay", () => {
    expect(parseExecConfig({ SEARCH_ROUTER_HEDGE_MS: "250" })).toMatchObject({ ok: true, config: { hedgeMs: 250 } });
  });
  test("overrides", () => {
    expect(parseExecConfig({ SEARCH_ROUTER_HEDGE_MS: "250", SEARCH_ROUTER_DEADLINE_MS: "4000" })).toEqual({
      ok: true,
      config: { hedgeMs: 250, callTimeoutMs: 8000, deadlineMs: 4000 },
    });
  });
  test.each(["abc", "0", "-5", "1.5"])("rejects %p", (value) => {
    expect(parseExecConfig({ SEARCH_ROUTER_HEDGE_MS: value }).ok).toBe(false);
  });

  test.each([
    ["SEARCH_ROUTER_HEDGE_MS", 2_147_483_647],
    ["SEARCH_ROUTER_CALL_TIMEOUT_MS", 715_826_215],
    ["SEARCH_ROUTER_DEADLINE_MS", 2_147_478_647],
  ] as const)("%s stays within the timer range, including CLI overhead", (name, max) => {
    expect(parseExecConfig({ [name]: String(max) }).ok).toBe(true);
    expect(parseExecConfig({ [name]: String(max + 1) })).toMatchObject({ ok: false, error: expect.stringContaining(name) });
    expect(parseExecConfig({ [name]: "3000000000" }).ok).toBe(false);
  });
});

describe("parsePaid", () => {
  test("paid backends are allowed unless SEARCH_ROUTER_PAID is off", () => {
    expect(parsePaid({})).toEqual({ ok: true, allowPaid: true });
    expect(parsePaid({ SEARCH_ROUTER_PAID: "" })).toEqual({ ok: true, allowPaid: true });
    expect(parsePaid({ SEARCH_ROUTER_PAID: "on" })).toEqual({ ok: true, allowPaid: true });
    expect(parsePaid({ SEARCH_ROUTER_PAID: "off" })).toEqual({ ok: true, allowPaid: false });
  });
  test("anything else is an error", () => {
    expect(parsePaid({ SEARCH_ROUTER_PAID: "0" }).ok).toBe(false);
  });
});
