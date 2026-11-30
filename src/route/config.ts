import { DEFAULT_EXEC_CONFIG, type ExecConfig } from "./execute.ts";

type Vars = Readonly<Record<string, string | undefined>>;

export type ParsedConfig = { ok: true; config: ExecConfig } | { ok: false; error: string };

const FIELDS = [
  ["hedgeMs", "SEARCH_ROUTER_HEDGE_MS"],
  ["callTimeoutMs", "SEARCH_ROUTER_CALL_TIMEOUT_MS"],
  ["deadlineMs", "SEARCH_ROUTER_DEADLINE_MS"],
] as const;

/** Timings from the SPEC defaults, overridable by environment variables holding whole milliseconds. `SEARCH_ROUTER_HEDGE_MS` turns the adaptive hedge delay into a fixed one. */
export function parseExecConfig(vars: Vars): ParsedConfig {
  const config: ExecConfig = { ...DEFAULT_EXEC_CONFIG };
  for (const [field, name] of FIELDS) {
    const text = vars[name];
    if (text === undefined || text === "") continue;
    const n = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < 1) {
      return { ok: false, error: `${name} must be a whole number of milliseconds, got "${text}"` };
    }
    config[field] = n;
  }
  return { ok: true, config };
}

export type ParsedPaid = { ok: true; allowPaid: boolean } | { ok: false; error: string };

/** `SEARCH_ROUTER_PAID=off` leaves `paid` backends out of every plan; unset, empty or `on` allows them. */
export function parsePaid(vars: Vars): ParsedPaid {
  const text = vars.SEARCH_ROUTER_PAID;
  if (text === undefined || text === "" || text === "on") return { ok: true, allowPaid: true };
  if (text === "off") return { ok: true, allowPaid: false };
  return { ok: false, error: `SEARCH_ROUTER_PAID must be "on" or "off", got "${text}"` };
}

export type DecisionMode = "auto" | "on" | "off";
export type ParsedDecision = { ok: true; decisionMode: DecisionMode } | { ok: false; error: string };

/** `SEARCH_ROUTER_DECISION=off` disables the Gemini Decision engine; unset, empty, `auto` or `on` enables it when `GEMINI_API_KEY` is set. */
export function parseDecision(vars: Vars): ParsedDecision {
  const text = vars.SEARCH_ROUTER_DECISION;
  if (text === undefined || text === "" || text === "auto") return { ok: true, decisionMode: "auto" };
  if (text === "on" || text === "off") return { ok: true, decisionMode: text };
  return { ok: false, error: `SEARCH_ROUTER_DECISION must be "auto", "on" or "off", got "${text}"` };
}
