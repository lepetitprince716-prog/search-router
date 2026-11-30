// The ledger keeps calls for a limited time (SPEC "Ledger"). A process prunes when it starts and, when it lives on,
// once a day.
import type { Ledger } from "./store.ts";

export const RETENTION_DAYS = 62;
export const RETENTION_MS = RETENTION_DAYS * 86_400_000;
export const PRUNE_EVERY_MS = 86_400_000;

export interface RetentionOptions {
  now?: () => number;
  /** Time between two prunes after the first one. */
  everyMs?: number;
}

/**
 * Prunes now, then every `everyMs`. A prune that fails (the file is locked, read-only) is logged and tried again at
 * the next turn: it never reaches the caller. Returns the function that stops the timer; the timer does not keep
 * the process alive.
 */
export function startRetention(ledger: Ledger, options: RetentionOptions = {}): () => void {
  const now = options.now ?? Date.now;
  const prune = (): void => {
    try {
      ledger.pruneCallsBefore(now() - RETENTION_MS);
    } catch (error) {
      console.error(`ledger: could not prune old calls: ${String(error).slice(0, 160)}`);
    }
  };
  prune();
  const timer = setInterval(prune, options.everyMs ?? PRUNE_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
