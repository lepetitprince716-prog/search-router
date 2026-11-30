// The background process's answers are parsed once, where they arrive: a malformed one is refused, and the
// caller answers in-process instead of printing from a broken object.
import type { SearchResponse } from "../outcome.ts";
import type { ReadResponse } from "../read/read.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isText = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const textOrNull = (value: unknown): boolean => value === null || isText(value);

function every(value: unknown, check: (item: Record<string, unknown>) => boolean): boolean {
  return Array.isArray(value) && value.every((item) => isObject(item) && check(item));
}

export function isSearchResponse(value: unknown): value is SearchResponse {
  if (!isObject(value)) return false;
  const { verdict, hits, classification, coverage, warnings, elapsedMs } = value;
  if (verdict !== "answered" && verdict !== "not_found_in_asked") return false;
  if (!every(hits, (h) => isText(h.title) && isText(h.url) && isText(h.snippet) && textOrNull(h.date) && isText(h.backend))) return false;
  if (!isObject(classification) || !isText(classification.kind)) return false;
  if (!isObject(coverage)) return false;
  if (!every(coverage.asked, (a) => isText(a.backend) && isText(a.outcome) && isNumber(a.latencyMs) && isNumber(a.hitCount) && typeof a.hedged === "boolean")) return false;
  if (!every(coverage.skipped, (s) => isText(s.backend) && isText(s.reason))) return false;
  return Array.isArray(warnings) && warnings.every(isText) && isNumber(elapsedMs);
}

export function isReadResponse(value: unknown): value is ReadResponse {
  if (!isObject(value)) return false;
  const { verdict, page, asked, warnings, elapsedMs } = value;
  if (verdict !== "read" && verdict !== "unreadable") return false;
  if (
    page !== null &&
    !(isObject(page) && isText(page.url) && textOrNull(page.title) && isText(page.text) && isText(page.backend) && typeof page.excerpt === "boolean" && typeof page.truncated === "boolean")
  ) {
    return false;
  }
  if (!every(asked, (a) => isText(a.backend) && isText(a.outcome) && isNumber(a.latencyMs))) return false;
  return Array.isArray(warnings) && warnings.every(isText) && isNumber(elapsedMs);
}
