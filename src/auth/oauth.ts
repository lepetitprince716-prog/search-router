// OpenRouter sign-in by OAuth PKCE. Vendor docs: https://openrouter.ai/docs/guides/overview/auth/oauth (checked 2026-11-29).
// OpenRouter returns `state` unchanged on the callback, and sends none when the user declines.
import { createHash } from "node:crypto";

export const AUTHORIZE_URL = "https://openrouter.ai/auth";
export const EXCHANGE_URL = "https://openrouter.ai/api/v1/auth/keys";
export const CALLBACK_PATH = "/oauth/openrouter";
/** OpenRouter's codes expire after 10 minutes; a state older than that cannot lead anywhere. */
export const STATE_TTL_MS = 10 * 60_000;
const EXCHANGE_TIMEOUT_MS = 20_000;
/** Sign-ins started and not finished that are remembered; the oldest is forgotten first. */
const MAX_PENDING = 16;

/** base64url without padding of the SHA-256 of the verifier (RFC 7636 S256). */
export function codeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export type SignInResult = { ok: true; key: string } | { ok: false; error: string };

export interface OpenRouterSignIn {
  /** A fresh authorization URL whose callback is this process on `port`. */
  start(port: number): string;
  /** Spends `state` (once, within 10 minutes of `start`) and exchanges `code` for a key. Errors never repeat the code. */
  finish(code: string | null, state: string | null): Promise<SignInResult>;
}

export interface SignInDeps {
  fetchImpl: typeof fetch;
  now: () => number;
  random: (bytes: number) => Uint8Array;
}

export function createOpenRouterSignIn(deps: SignInDeps): OpenRouterSignIn {
  const pending = new Map<string, { verifier: string; issuedAt: number }>();
  const draw = (): string => Buffer.from(deps.random(32)).toString("base64url");

  function start(port: number): string {
    const now = deps.now();
    for (const [state, entry] of pending) if (now - entry.issuedAt > STATE_TTL_MS) pending.delete(state);
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
    const verifier = draw();
    const state = draw();
    pending.set(state, { verifier, issuedAt: now });
    const params = new URLSearchParams({
      callback_url: `http://localhost:${port}${CALLBACK_PATH}`,
      code_challenge: codeChallenge(verifier),
      code_challenge_method: "S256",
      state,
      key_label: "search-router",
    });
    return `${AUTHORIZE_URL}?${params}`;
  }

  async function finish(code: string | null, state: string | null): Promise<SignInResult> {
    if (state === null || state === "") return { ok: false, error: "OpenRouter did not complete the sign-in." };
    const entry = pending.get(state);
    if (entry === undefined) return { ok: false, error: "This sign-in was not started here, or was already used." };
    pending.delete(state);
    if (deps.now() - entry.issuedAt > STATE_TTL_MS) return { ok: false, error: "This sign-in is more than 10 minutes old." };
    if (code === null || code === "") return { ok: false, error: "OpenRouter sent no code." };

    let response: Response;
    try {
      response = await deps.fetchImpl(EXCHANGE_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, code_verifier: entry.verifier, code_challenge_method: "S256" }),
        signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, error: "Could not reach OpenRouter to finish the sign-in." };
    }
    if (!response.ok) {
      void response.body?.cancel();
      const why = response.status === 403 ? ": the code was invalid or has expired" : "";
      return { ok: false, error: `OpenRouter refused the code (HTTP ${response.status})${why}.` };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { ok: false, error: "OpenRouter's answer was not JSON." };
    }
    const key = typeof body === "object" && body !== null ? (body as { key?: unknown }).key : undefined;
    if (typeof key !== "string" || key === "") return { ok: false, error: "OpenRouter's answer held no key." };
    return { ok: true, key };
  }

  return { start, finish };
}
