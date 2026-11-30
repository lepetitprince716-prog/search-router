import { matchesSite } from "../backends/site.ts";
import { lowOnBudget } from "../ledger/budget.ts";
import { hashQuery, type BackendState, type Ledger, type LedgerSnapshot } from "../ledger/store.ts";
import type { Backend, Budget, Hit, Kind, Outcome, SearchRequest } from "../outcome.ts";
import { settleCall } from "./cooldown.ts";
import { faultOutcome, type Faults } from "./faults.ts";
import { holdingBack, NO_STATE } from "./plan.ts";

export interface ExecConfig {
  /** Fixed hedge delay; `null` means adaptive, following the running backend (`hedgeDelayMs`). */
  hedgeMs: number | null;
  /** One backend call. */
  callTimeoutMs: number;
  /** The whole search. */
  deadlineMs: number;
}

export const DEFAULT_EXEC_CONFIG: ExecConfig = { hedgeMs: null, callTimeoutMs: 8000, deadlineMs: 10_000 };

export const HEDGE_LATENCY_FACTOR = 1.5;
export const HEDGE_MIN_MS = 700;
export const HEDGE_MAX_MS = 4000;
export const HEDGE_NO_HISTORY_MS = 1500;

/**
 * How long to wait on a running backend before starting the next one beside it (SPEC "Execution"): a fixed
 * `config.hedgeMs` when set; else the 90th percentile of the backend's recent latency, so that only a call
 * in its slow tail is hedged; with too few samples for a percentile (`P90_MIN_SAMPLES`) 1.5 times the median,
 * and 1.5 s with no history. Kept between 700 ms and 4 s, except for the fixed delay.
 */
export function hedgeDelayMs(config: ExecConfig, latency: Pick<BackendState, "medianLatencyMs" | "p90LatencyMs">): number {
  if (config.hedgeMs !== null) return config.hedgeMs;
  const { medianLatencyMs, p90LatencyMs } = latency;
  const wait = p90LatencyMs ?? (medianLatencyMs === null ? HEDGE_NO_HISTORY_MS : medianLatencyMs * HEDGE_LATENCY_FACTOR);
  return Math.min(HEDGE_MAX_MS, Math.max(HEDGE_MIN_MS, wait));
}

/**
 * A service may ignore the domain filter it was sent (seen live with one of them). The router keeps only
 * hits on the asked site, whatever the service returned; none left is `empty`.
 */
export function keepOnSite(outcome: Outcome, site: string | null): Outcome {
  if (outcome.type !== "hits" || site === null) return outcome;
  const hits = outcome.hits.filter((hit) => matchesSite(hit.url, site));
  return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
}

/** Drop hits dated before `after` before execution stops, so stale hits trigger failover instead of ending the search. */
export function keepAfter(outcome: Outcome, after: string | null): Outcome {
  if (outcome.type !== "hits" || after === null) return outcome;
  const hits = outcome.hits.filter((hit) => hit.date === null || hit.date >= after);
  return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
}

export type AttemptOutcome = Outcome | { type: "aborted" };

export interface Attempt {
  backend: Backend;
  outcome: AttemptOutcome;
  latencyMs: number;
  /** Started by the hedge timer while another call was still running. */
  hedged: boolean;
}

export interface ExecResult {
  /** In the order the calls were started. */
  attempts: Attempt[];
  /** Hits in the order they arrived; the first batch belongs to the winner. */
  arrivals: Hit[];
  winner: Backend | null;
}

export interface ExecInput {
  /** `plan` order. */
  backends: readonly Backend[];
  request: SearchRequest;
  /** The classified kind: backends whose `specialties` include it are specialists. */
  kind: Kind;
  config: ExecConfig;
  ledger: Ledger;
  /** What the ledger knew about the backends when the search was planned: `search` reads it once and `plan` and `execute` share it. */
  snapshot: LedgerSnapshot;
  faults: Faults;
  now?: () => number;
}

type StopReason = "timeout" | "stopped";

/** A specialist starts paired with a general backend when at least half of this many recent calls, or more, missed (SPEC "Fan-out"). */
export const PAIR_MIN_CALLS = 5;
/** How long hits from the general half of a pair wait for the specialist before they are taken alone. */
export const PAIR_WAIT_MS = 800;

/** What the executor reads from a backend, once per search. */
type Priced = { ok: true; budget: Budget; cost: number } | { ok: false; detail: string };

/** Stands in for the budget of a backend that could not be read, where the ledger still needs one: it sets no long cooldown. */
const UNREADABLE_BUDGET: Budget = { type: "unknown" };

/**
 * Hedged execution (SPEC "Execution").
 *
 * quick: start the first backend; if it has no hits after the hedge delay (`hedgeDelayMs`), start the
 * next one beside it, passing over metered backends with under 20% of their budget left (they still
 * run as failover). `empty`, `quota`, `throttled` and `failed` start the next one at once when nothing else is
 * running (a hedge already in flight is that next one). When a specialist (a backend with the request's kind
 * among its specialties) ends without hits, the next specialist and the first general backend start together
 * (a low-budget one is passed over for the next with allowance; it waits for the specialists to end).
 * First hits win and the rest are aborted. A `paid` backend is never a hedge and never starts in a pair: it
 * starts only when nothing is running and no call has returned hits.
 *
 * Paired start: when the first backend is a specialist that missed in at least half of its recent calls (at least
 * `PAIR_MIN_CALLS` of them), the first general backend that is hedgeable and not saving starts beside it, and no
 * hedge is armed while they run. Specialist hits end the search at once; general hits wait up to `PAIR_WAIT_MS` for
 * the specialist and are merged after its hits.
 *
 * verify: start the first two backends of different families together and wait for both. A backend
 * that comes back without hits is replaced by the next one from a family not yet answered.
 *
 * Nothing a backend does can end the process or leave the search hanging (SPEC "Execution"). `budget` and `costOf`
 * are read once, before the backend is called: a throw there is a transient failure of that backend, recorded at
 * cost 0 without calling it. A throw while a call is being settled turns that call into a transient failure and the
 * search goes on. A throw anywhere else in the machinery ends the search with what has arrived.
 */
export function execute(input: ExecInput): Promise<ExecResult> {
  const { request, config, ledger, faults, snapshot } = input;
  const now = input.now ?? Date.now;
  const verify = request.need === "verify";
  const queryHash = hashQuery(request.query);
  const stateOf = (backend: Backend): BackendState | undefined => snapshot[backend.id];

  const priced = new Map<Backend, Priced>();
  const pricing = (backend: Backend): Priced => {
    let p = priced.get(backend);
    if (p === undefined) {
      try {
        p = { ok: true, budget: backend.budget, cost: backend.costOf(request) };
      } catch (error) {
        p = { ok: false, detail: `backend could not be priced: ${String(error).slice(0, 160)}` };
      }
      priced.set(backend, p);
    }
    return p;
  };
  const budgetOf = (backend: Backend): Budget | null => {
    const p = pricing(backend);
    return p.ok ? p.budget : null;
  };
  const isPaid = (backend: Backend): boolean => budgetOf(backend)?.type === "paid";
  // A paid backend is never a specialist here: it is planned last and only ever runs as the final failover.
  const isSpecialist = (backend: Backend): boolean => !isPaid(backend) && backend.specialties.includes(input.kind);
  /** A hedge spends allowance for speed: not worth it on a nearly empty metered budget, never worth money, and not on a backend that cannot be priced. */
  const hedgeable = (backend: Backend): boolean => {
    const budget = budgetOf(backend);
    return budget !== null && budget.type !== "paid" && !lowOnBudget(budget, stateOf(backend)?.spentInWindow ?? 0);
  };
  const missesOften = (backend: Backend): boolean => {
    const state = stateOf(backend);
    return state !== undefined && state.recentCalls >= PAIR_MIN_CALLS && state.recentMisses * 2 >= state.recentCalls;
  };
  const companionable = (backend: Backend): boolean => {
    const budget = budgetOf(backend);
    return !isSpecialist(backend) && hedgeable(backend) && budget !== null && !holdingBack(budget, stateOf(backend) ?? NO_STATE, now());
  };

  return new Promise<ExecResult>((resolve) => {
    const attempts: Attempt[] = [];
    const arrivals: Hit[] = [];
    const running = new Map<Attempt, { controller: AbortController; stop: () => void }>();
    const settled: Promise<void>[] = [];
    const unlaunched = [...input.backends];
    const familiesWithHits = new Set<string>();
    let winner: Backend | null = null;
    let finished = false;
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
    let pair: { specialist: Attempt; companion: Attempt } | null = null;
    /** Hits of the general half of a pair, waiting for the specialist. */
    let held: { backend: Backend; hits: Hit[] } | null = null;
    let holdTimer: ReturnType<typeof setTimeout> | undefined;

    const deadlineTimer = setTimeout(() => finish(), config.deadlineMs);

    /** A throw in a timer or a continuation would reach the process: it ends the search with what has arrived instead. */
    function guarded(step: () => void): void {
      try {
        step();
      } catch (error) {
        console.error(`search: executor error, ending the search: ${String(error).slice(0, 160)}`);
        finish();
      }
    }

    function finish(): void {
      if (finished) return;
      finished = true;
      clearTimeout(deadlineTimer);
      clearTimeout(hedgeTimer);
      clearTimeout(holdTimer);
      if (held !== null) {
        arrivals.push(...held.hits);
        winner ??= held.backend;
        held = null;
      }
      for (const call of running.values()) {
        try {
          call.stop();
        } catch (error) {
          console.error(`search: could not stop a call: ${String(error).slice(0, 160)}`);
        }
      }
      // Every entry of `settled` handles its own errors, so this always resolves.
      void Promise.all(settled).then(() => resolve({ attempts, arrivals, winner }));
    }

    /** Wait on `current` (the call just started) for the hedge delay, then start the next hedgeable backend. */
    function armHedge(current: Backend): void {
      clearTimeout(hedgeTimer);
      if (verify || finished || !unlaunched.some(hedgeable)) return;
      hedgeTimer = setTimeout(
        () =>
          guarded(() => {
            if (finished) return;
            const next = unlaunched.findIndex(hedgeable);
            if (next >= 0) launch(unlaunched.splice(next, 1)[0], true);
          }),
        hedgeDelayMs(config, stateOf(current) ?? NO_STATE),
      );
    }

    function launch(backend: Backend | undefined, hedged = false): Attempt | undefined {
      if (backend === undefined || finished) return undefined;
      const attempt: Attempt = { backend, outcome: { type: "aborted" }, latencyMs: 0, hedged };
      attempts.push(attempt);
      const started = now();
      const controller = new AbortController();
      let reason: StopReason | null = null;
      const injected = faults.get(backend.id);
      const p = pricing(backend);
      // An injected fault, or a backend that could not be priced, is answered without calling it, at no cost.
      const forced: Outcome | undefined = injected !== undefined ? faultOutcome(injected) : p.ok ? undefined : { type: "failed", transient: true, detail: p.detail };
      const cost = forced === undefined && p.ok ? p.cost : 0;

      let timeout: ReturnType<typeof setTimeout> | undefined;
      let release: (outcome: AttemptOutcome) => void = () => {};
      const stopped = new Promise<AttemptOutcome>((r) => {
        release = r;
      });
      const stop = (why: StopReason): void => {
        reason ??= why;
        controller.abort();
        release(why === "timeout" ? { type: "failed", transient: true, detail: "call timed out" } : { type: "aborted" });
      };
      running.set(attempt, { controller, stop: () => stop("stopped") });

      let answer: Promise<AttemptOutcome>;
      if (forced !== undefined) {
        answer = Promise.resolve(forced);
      } else {
        timeout = setTimeout(() => stop("timeout"), config.callTimeoutMs);
        answer = (async () =>
          keepAfter(keepOnSite(await backend.search(request, controller.signal), request.site), request.after))().catch(
          (error: unknown): Outcome => ({ type: "failed", transient: true, detail: `backend threw: ${String(error).slice(0, 160)}` }),
        );
      }

      settled.push(
        Promise.race([answer, stopped])
          .then((outcome) => {
            clearTimeout(timeout);
            running.delete(attempt);
            attempt.outcome = reason === "stopped" ? { type: "aborted" } : outcome;
            attempt.latencyMs = now() - started;
            let ts: number | undefined;
            try {
              ts = now();
              onSettled(attempt);
            } catch (error) {
              // The answer could not be settled (a malformed answer, a failing hook): the call counts as a
              // transient failure of its backend, and the search goes on with the next one.
              attempt.outcome = { type: "failed", transient: true, detail: `settling the call threw: ${String(error).slice(0, 160)}` };
              guarded(() => onSettled(attempt));
            }
            // After settling, so the ledger holds the outcome the search ended with, once.
            guarded(() => account(attempt, cost, ts ?? now()));
          })
          .catch((error: unknown) => {
            // Reached only when the continuation above itself failed: never leave the search hanging or the process exposed.
            console.error(`search: executor error, ending the search: ${String(error).slice(0, 160)}`);
            finish();
          }),
      );
      armHedge(backend);
      return attempt;
    }

    /** Ledger: every call is recorded; paid backends bill only on answered (`hits`/`empty`) calls; faults/unpriced cost 0. */
    function account(attempt: Attempt, cost: number, ts: number): void {
      const { backend, outcome } = attempt;
      const budget = budgetOf(backend) ?? UNREADABLE_BUDGET;
      const billed = budget.type === "paid" && outcome.type !== "hits" && outcome.type !== "empty" ? 0 : cost;
      settleCall(
        ledger,
        { id: backend.id, budget },
        { ts, backend: backend.id, outcome: outcome.type, latencyMs: attempt.latencyMs, cost: billed, queryHash },
        outcome.type === "aborted" ? null : outcome,
      );
    }

    function onSettled(attempt: Attempt): void {
      const { outcome, backend } = attempt;
      if (outcome.type === "aborted") return;
      if (outcome.type === "hits" && pair !== null && attempt === pair.companion && running.has(pair.specialist)) {
        held = { backend, hits: outcome.hits };
        holdTimer = setTimeout(() => guarded(finish), PAIR_WAIT_MS);
        return;
      }
      // The other half of a pair settled while general hits wait: with hits it goes first, without them the wait is over.
      if (held !== null && outcome.type !== "hits") return finish();
      if (outcome.type === "hits") {
        arrivals.push(...outcome.hits);
        winner ??= backend;
        familiesWithHits.add(backend.family);
        if (!verify) return finish();
      }
      if (finished) return;
      if (verify) return continueVerify();
      if (outcome.type !== "hits" && running.size === 0) {
        if (unlaunched.length === 0) return finish();
        if (isSpecialist(backend)) return launchAfterSpecialist();
        launch(unlaunched.shift());
      }
    }

    /**
     * A specialist ended without hits: the next specialist and a general backend start together. The general one
     * is a hedge of sorts, so a low-budget metered backend is passed over for the next one with allowance, and
     * starts only as failover once no specialist is left.
     */
    function launchAfterSpecialist(): void {
      const specialist = unlaunched.findIndex(isSpecialist);
      if (specialist >= 0) launch(unlaunched.splice(specialist, 1)[0]);
      const general = unlaunched.findIndex((b) => !isSpecialist(b) && (specialist < 0 || hedgeable(b)));
      if (general >= 0) launch(unlaunched.splice(general, 1)[0]);
    }

    /** A paid backend waits until nothing is running and nothing has answered; any other backend may start. */
    const startable = (backend: Backend): boolean => !isPaid(backend) || (running.size === 0 && arrivals.length === 0);

    function continueVerify(): void {
      const needMore = running.size + familiesWithHits.size < 2;
      if (needMore) {
        const busy = new Set([...running.keys()].map((a) => a.backend.family));
        const next = unlaunched.findIndex((b) => !familiesWithHits.has(b.family) && !busy.has(b.family) && startable(b));
        if (next >= 0) launch(unlaunched.splice(next, 1)[0]);
      }
      if (running.size === 0) finish();
    }

    // Start.
    guarded(() => {
      const first = unlaunched.shift();
      if (first === undefined) return finish();
      const started = launch(first);
      if (verify) {
        const other = unlaunched.findIndex((b) => b.family !== first.family && startable(b));
        if (other >= 0) launch(unlaunched.splice(other, 1)[0]);
      } else if (started !== undefined && isSpecialist(first) && missesOften(first)) {
        const index = unlaunched.findIndex(companionable);
        const companion = index >= 0 ? launch(unlaunched.splice(index, 1)[0], true) : undefined;
        if (companion !== undefined) {
          clearTimeout(hedgeTimer);
          pair = { specialist: started, companion };
        }
      }
    });
  });
}
