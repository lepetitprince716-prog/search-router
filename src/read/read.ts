import { truncate } from "../backends/hit.ts";
import type { DecisionEngine } from "../decision/engine.ts";
import type { KeyStore } from "../keys/store.ts";
import { remaining } from "../ledger/budget.ts";
import { hashQuery, type Ledger } from "../ledger/store.ts";
import type { Budget, ReadOutcome } from "../outcome.ts";
import { settleCall, snapshotOrEmpty } from "../route/cooldown.ts";
import type { ExecConfig } from "../route/execute.ts";
import { faultOutcome, type Faults } from "../route/faults.ts";
import { compareRanked, holdingBack, NO_STATE, type Ranked } from "../route/plan.ts";
import { createJinaReader } from "./jina.ts";
import { createParallelFetchReader } from "./parallel-fetch.ts";
import type { Reader } from "./reader.ts";
import { DEFAULT_MAX_CHARS } from "./request.ts";
import { screenRead } from "./screen.ts";
import { createTinyfishFetchReader } from "./tinyfish-fetch.ts";
import { httpUrl } from "./url.ts";

// Reading a page (SPEC "Backends"): readers one after the other, first page wins, in the order of the search plan
// (`compareRanked`: allowance to spare first, then the lower recent latency, then registry order). Every call is
// written to the ledger and sets cooldowns like a search call. A reader in cooldown is tried last, never skipped.

export type ReadWarning = "injection_sanitized";

export interface ReadResponse {
  verdict: "read" | "unreadable";
  /** `excerpt`: the reader returned passages, not the whole page. `truncated`: the text was cut to `max_chars`. */
  page: { url: string; title: string | null; text: string; backend: string; excerpt: boolean; truncated: boolean } | null;
  asked: { backend: string; outcome: string; latencyMs: number }[];
  warnings: ReadWarning[];
  elapsedMs: number;
  /** Answered from the answer cache; `asked` is that of the original read. */
  cached?: { ageMs: number };
}

export interface ReadDeps {
  readers: readonly Reader[];
  ledger: Ledger;
  faults: Faults;
  config: ExecConfig;
  /** Judges the windows of a page that look like injection without certainty; without it the deterministic layers stand alone. */
  decision?: DecisionEngine;
  now?: () => number;
}

async function attempt(reader: Reader, url: string, deps: ReadDeps): Promise<ReadOutcome> {
  const injected = deps.faults.get(reader.id);
  if (injected !== undefined) {
    const outcome = faultOutcome(injected);
    // A reader has no "empty": a page with nothing to read is about the page, so it is `rejected` and sets no cooldown.
    return outcome.type === "hits" || outcome.type === "empty" ? { type: "rejected", detail: "injected fault" } : outcome;
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<ReadOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ type: "failed", transient: true, detail: "call timed out" });
    }, deps.config.callTimeoutMs);
  });
  try {
    const answer = (async () => reader.read(url, controller.signal))().catch(
      (error: unknown): ReadOutcome => ({ type: "failed", transient: true, detail: `reader threw: ${String(error).slice(0, 160)}` }),
    );
    return await Promise.race([answer, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The readers in the order they are tried: those not in cooldown ranked like search backends, then those in
 * cooldown ranked the same way. One look at the ledger; a ledger that cannot be read gives registry order.
 */
function orderReaders(readers: readonly Reader[], ledger: Ledger, now: number): Reader[] {
  const snapshot = snapshotOrEmpty(ledger, readers, now);
  const ranked = readers.flatMap((reader, index) => {
    const state = snapshot[reader.id] ?? NO_STATE;
    let budget: Budget;
    try {
      budget = reader.budget;
    } catch (error) {
      // A reader that cannot be ranked or accounted for is left out; the others keep what the ledger knows of them.
      console.error(`read: ${reader.id} left out, its budget cannot be read: ${String(error).slice(0, 160)}`);
      return [];
    }
    const left = remaining(budget, state.spentInWindow);
    if (left !== null && left < 1) return [];
    const rank: Ranked = { budget, state, quality: null, specialist: false, saving: holdingBack(budget, state, now), index };
    return [{ reader, rank, cooling: state.cooldown !== null }];
  });
  const byRank = (a: (typeof ranked)[number], b: (typeof ranked)[number]) => compareRanked(a.rank, b.rank);
  return [...ranked.filter((r) => !r.cooling).sort(byRank), ...ranked.filter((r) => r.cooling).sort(byRank)].map((r) => r.reader);
}

/** `url` and `maxChars` come from `parseReadRequest` and are trusted here; a missing `maxChars` means `DEFAULT_MAX_CHARS`. */
export async function readWith(url: string, maxChars: number | undefined, deps: ReadDeps): Promise<ReadResponse> {
  const limit = maxChars ?? DEFAULT_MAX_CHARS;
  const clock = deps.now ?? Date.now;
  const started = clock();
  const asked: ReadResponse["asked"] = [];
  const unreadable = (): ReadResponse => ({ verdict: "unreadable", page: null, asked, warnings: [], elapsedMs: clock() - started });
  if (httpUrl(url) === null) return unreadable();

  const queryHash = hashQuery(url);
  const enabled = deps.readers.filter((r) => r.enabled?.() !== false);
  const ordered = orderReaders(enabled, deps.ledger, started);

  for (const reader of ordered) {
    const callStarted = clock();
    const outcome = await attempt(reader, url, deps);
    const latencyMs = clock() - callStarted;
    const ts = clock();
    const injected = deps.faults.has(reader.id);
    settleCall(
      deps.ledger,
      reader,
      { ts, backend: reader.id, outcome: outcome.type === "page" ? "hits" : outcome.type, latencyMs, cost: injected ? 0 : 1, queryHash },
      // A dead page never triggers a rejection cooldown for a reader. Its recorded rejection still ends a failure streak.
      outcome.type === "page" || outcome.type === "rejected" ? null : outcome,
    );
    asked.push({ backend: reader.id, outcome: outcome.type, latencyMs });
    if (outcome.type === "page") {
      const { url: pageUrl, backend } = outcome.page;
      const { title, text, neutralized } = await screenRead(outcome.page, deps.decision);
      return {
        verdict: "read",
        page: { url: pageUrl, title, text: truncate(text, limit), backend, excerpt: outcome.page.excerpt === true, truncated: text.length > limit },
        asked,
        warnings: neutralized > 0 ? ["injection_sanitized"] : [],
        elapsedMs: clock() - started,
      };
    }
  }
  return unreadable();
}

/** The readers in registry order. A long-lived process builds them once, so warmed sessions are reused. */
export function defaultReaders(keys: KeyStore): Reader[] {
  return [
    createJinaReader(() => keys.get("JINA_API_KEY")),
    createParallelFetchReader(() => keys.get("PARALLEL_API_KEY")),
    createTinyfishFetchReader(() => keys.get("TINYFISH_API_KEY")),
  ];
}
