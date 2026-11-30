import type { Need, SearchRequest } from "../outcome.ts";

/** Untrusted input from the CLI or an MCP tool call. Every field is optional text or number. */
export interface RawSearchInput {
  query?: unknown;
  need?: unknown;
  after?: unknown;
  site?: unknown;
  newName?: unknown;
  maxResults?: unknown;
}

export type ParsedRequest = { ok: true; request: SearchRequest } | { ok: false; error: string };

const NEEDS: readonly Need[] = ["quick", "verify"];
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;

export const DEFAULT_MAX_RESULTS = 8;

function isRealDate(s: string): boolean {
  const m = ISO_DATE.exec(s);
  if (!m) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
}

function text(value: unknown): string | null | "invalid" {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return "invalid";
  const t = value.trim();
  return t === "" ? null : t;
}

export function parseSearchRequest(raw: RawSearchInput): ParsedRequest {
  const query = text(raw.query);
  if (query === "invalid" || query === null) return { ok: false, error: "query must be a non-empty string" };

  const needText = text(raw.need);
  if (needText === "invalid") return { ok: false, error: "need must be a string" };
  const need = needText ?? "quick";
  if (!NEEDS.includes(need as Need)) return { ok: false, error: `need must be one of ${NEEDS.join(", ")}` };

  const after = text(raw.after);
  if (after === "invalid") return { ok: false, error: "after must be a string" };
  if (after !== null && !isRealDate(after)) return { ok: false, error: "after must be a date as YYYY-MM-DD" };

  const siteText = text(raw.site);
  if (siteText === "invalid") return { ok: false, error: "site must be a string" };
  const site = siteText === null ? null : siteText.toLowerCase().replace(/^www\./, "");
  if (site !== null && !DOMAIN.test(site)) return { ok: false, error: "site must be a bare domain such as example.com" };

  const newName = text(raw.newName);
  if (newName === "invalid") return { ok: false, error: "newName must be a string" };

  let maxResults = DEFAULT_MAX_RESULTS;
  if (raw.maxResults !== undefined && raw.maxResults !== null) {
    const n = typeof raw.maxResults === "string" && /^\d+$/.test(raw.maxResults) ? Number(raw.maxResults) : raw.maxResults;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 20) {
      return { ok: false, error: "maxResults must be an integer from 1 to 20" };
    }
    maxResults = n;
  }

  return { ok: true, request: { query, need: need as Need, after, site, newName, maxResults } };
}
