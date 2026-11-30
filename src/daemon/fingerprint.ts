// What makes two callers interchangeable for one background process (SPEC "Background process"). The result is
// a hash: a value never leaves this function, so a key or a proxy address cannot reach a file name or a screen.
import { createHash } from "node:crypto";
import { KEY_SOURCE_NAMES } from "../keys/names.ts";

const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];
const TLS_VARS = ["NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS"];

// The settings that change what an answer is. `SEARCH_ROUTER_HOME` is not here: it picks the folder the state file lives in.
const SETTING_VARS = [
  "SEARCH_ROUTER_HEDGE_MS",
  "SEARCH_ROUTER_PAID",
  "SEARCH_ROUTER_DECISION",
  "SEARCH_ROUTER_DECISION_PROVIDERS",
  "SEARCH_ROUTER_OPENROUTER_MODELS",
  "SEARCH_ROUTER_CACHE_TTL_S",
  "SEARCH_ROUTER_CALL_TIMEOUT_MS",
  "SEARCH_ROUTER_DEADLINE_MS",
];

export const FINGERPRINT_VARS: readonly string[] = [...PROXY_VARS, ...TLS_VARS, ...SETTING_VARS, ...KEY_SOURCE_NAMES];

export const FINGERPRINT_LENGTH = 12;

/** First 12 hex characters of a SHA-256 over the listed variables. `read` is called only with names from `FINGERPRINT_VARS`. */
export function fingerprint(read: (name: string) => string | undefined): string {
  const hash = createHash("sha256");
  for (const name of [...FINGERPRINT_VARS].sort()) {
    const value = read(name);
    // An empty value counts as unset, as it does everywhere else the router reads a variable.
    if (value !== undefined && value !== "") hash.update(`${name}=${value}\n`);
  }
  return hash.digest("hex").slice(0, FINGERPRINT_LENGTH);
}

export function processFingerprint(): string {
  return fingerprint((name) => process.env[name]);
}
