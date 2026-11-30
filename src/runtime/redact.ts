// What may be written to a log or to standard error: no key, no token, no header value, no URL with a query.
// Applied to every line the background process and the MCP server write about their own errors.
import { KEY_NAMES } from "../keys/names.ts";
import type { KeyStore } from "../keys/store.ts";

export const MAX_LINE_CHARS = 300;

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/gi;
/** A URL written without a scheme (`host/path?key=...`): a host, an optional path, then a query or fragment of at least one character. */
const SCHEMELESS_URL_PATTERN = /\b(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|(?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:\/[^\s"'<>)\]?#]*)?[?#](?!\.)[^\s"'<>)\]]+/gi;
// A name may be quoted (`"authorization": "..."`, `'x-api-key': '...'`, also with escaped quotes inside a JSON string); a
// quoted value is hidden up to its closing quote. Unquoted, `Authorization` loses its scheme word (any, or none) and the
// token after it, and `Cookie` / `Set-Cookie` every `name=value` pair, which are separated by `;`.
const AUTHORIZATION_PATTERN = /(\b(?:proxy-authorization|authorization)\\?["']?\s*[:=]\s*)(?:(\\?["'])(?:(?!\2)[^\r\n])*(?:\2)?|(?:[a-z]+\s+)?[^\s,;"'&]+)/gi;
const COOKIE_PATTERN = /(\b(?:set-cookie|cookie)\\?["']?\s*[:=]\s*)(?:(\\?["'])(?:(?!\2)[^\r\n])*(?:\2)?|[^\s;,"']+(?:;\s*[^\s;,"']+)*)/gi;
const HEADER_PATTERN = /(\b(?:x-goog-api-key|x-api-key|api-key|api_key|apikey|access_token|token|secret|password)\\?["']?\s*[:=]\s*)(?:(\\?["'])(?:(?!\2)[^\r\n])*(?:\2)?|[^\s,;"'&]+)/gi;
const SCHEME_PATTERN = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]+/g;
/** A key shorter than this is not replaced by value: it would match ordinary words. */
const MIN_SECRET_CHARS = 6;

/** A URL without its query string, fragment and credentials: the first two carry the search text and sometimes a key, the last a proxy login. */
function withoutQuery(url: string): string {
  const bare = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1");
  const cut = bare.search(/[?#]/);
  return cut < 0 ? bare : bare.slice(0, cut);
}

/**
 * `text` on one line, with URLs cut before their query, header-like and key-like values hidden, and every value in `secrets` replaced.
 *
 * Callers pass text: an error message or a line written to stderr. The header patterns are a net for header text inside such
 * a message, not a parser of printed objects. What `Bun.inspect`, `util.inspect` or `JSON.stringify` writes for headers is not
 * reliably hidden: an array with no header name beside it, an array printed over several lines, a cookie value with a quote in
 * it. A caller that has to print headers removes their values before it prints them.
 */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text
    .replace(URL_PATTERN, withoutQuery)
    .replace(SCHEMELESS_URL_PATTERN, withoutQuery)
    .replace(AUTHORIZATION_PATTERN, "$1[hidden]")
    .replace(COOKIE_PATTERN, "$1[hidden]")
    .replace(HEADER_PATTERN, "$1[hidden]")
    .replace(SCHEME_PATTERN, "$1 [hidden]");
  for (const secret of secrets) {
    if (secret.length >= MIN_SECRET_CHARS) out = out.split(secret).join("[key]");
  }
  return out.replace(CONTROL_PATTERN, " ").trim();
}

/** The message of whatever was thrown, redacted, as one line of at most `MAX_LINE_CHARS` including `prefix`. */
export function errorLine(prefix: string, error: unknown, secrets: readonly string[] = []): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${prefix}${redact(message, secrets)}`.slice(0, MAX_LINE_CHARS);
}

/** The values of the keys this process holds, read when asked so that a key set later is covered too. Never logged themselves. */
export function keyValues(keys: KeyStore): () => string[] {
  return () => KEY_NAMES.flatMap((name) => keys.get(name) ?? []);
}
