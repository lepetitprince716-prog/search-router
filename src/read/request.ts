// The one place a `read` request is validated. The CLI, the MCP tool and the background process endpoint all call
// `parseReadRequest`; what comes out is trusted by everything behind it (SPEC "Code rules").
import { checkReadUrl, type UrlCheck } from "./url.ts";

/** Used when the caller gives no `max_chars`. */
export const DEFAULT_MAX_CHARS = 20_000;
export const MIN_MAX_CHARS = 200;
export const MAX_MAX_CHARS = 200_000;

/** Untrusted input: whatever the CLI, a JSON-RPC call or an HTTP body carried. */
export interface RawReadInput {
  url?: unknown;
  maxChars?: unknown;
}

/** `maxChars` is `undefined` when the caller gave none: the reader then applies `DEFAULT_MAX_CHARS`. */
export type ParsedRead = { ok: true; url: string; maxChars: number | undefined } | { ok: false; error: string };

const URL_ERRORS: Record<Extract<UrlCheck, { ok: false }>["reason"], string> = {
  "not-http": "url must be an absolute http or https URL",
  credentials: "url must not carry a user name or password",
  "private-host": "url points to a local or private network address; it is not sent to a reader service",
};

export function parseReadRequest(raw: RawReadInput): ParsedRead {
  const checked: UrlCheck = typeof raw.url === "string" ? checkReadUrl(raw.url) : { ok: false, reason: "not-http" };
  if (!checked.ok) return { ok: false, error: URL_ERRORS[checked.reason] };
  const { url } = checked;

  const max = raw.maxChars;
  if (max === undefined || max === null) return { ok: true, url, maxChars: undefined };
  if (typeof max !== "number" || !Number.isInteger(max) || max < MIN_MAX_CHARS || max > MAX_MAX_CHARS) {
    return { ok: false, error: `max chars must be a whole number from ${MIN_MAX_CHARS} to ${MAX_MAX_CHARS}` };
  }
  return { ok: true, url, maxChars: max };
}
