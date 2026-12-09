// The decision provider router (SPEC "Decision API"): tries the providers in order inside the caller's time cap, each
// attempt under its own timer, skipping those without a key, resting or out of allowance, and writes every call to the
// ledger under the provider's id.
import { warmConnection } from "../backends/http.ts";
import type { KeyStore } from "../keys/store.ts";
import { hashQuery, Ledger, type CallOutcome } from "../ledger/store.ts";
import type { Outcome } from "../outcome.ts";
import { settleCall } from "../route/cooldown.ts";
import { normalizeAnswers } from "./answers.ts";
import type { DecisionEngine, DecisionSource } from "./engine.ts";
import { GEMINI } from "./gemini.ts";
import { OPENROUTER } from "./openrouter.ts";
import { DECISION_PROVIDER_IDS, type DecisionProvider, type DecisionProviderId, type ProviderFailure } from "./provider.ts";
import { classifyQuestions, gateQuestions, screenQuestions, type Answers, type QuestionSet } from "./questions.ts";
import { JEV } from "./systemone.ts";
import { postDecision, type HttpReply } from "./transport.ts";

export const DECISION_PROVIDERS: readonly DecisionProvider[] = [GEMINI, JEV, OPENROUTER];

/**
 * Each provider attempt's own timer inside the caller's 2 s cap: a provider that hangs is rested, not waited on.
 * A Gemini call on a warm connection answered in 0.4 to 0.6 s and one that opened a new connection in 1.0 to 1.2 s
 * (measured 2026-11-29), so a shorter timer would fail every first call of a process.
 */
export const ATTEMPT_MS = 1500;
/** The key check on the onboarding page waits longer: the user pressed a button and is watching. */
export const PROBE_MS = 10_000;

export interface DecisionRouterDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  ledger?: Ledger;
  order?: readonly DecisionProviderId[];
  openrouterModels?: readonly string[];
  attemptMs?: number;
}

type Attempt =
  | { type: "answered"; answers: Answers; latencyMs: number }
  | { type: "aborted" }
  | { type: "next-model"; detail: string }
  | { type: "next-provider"; detail: string };

interface Context {
  fetchImpl: typeof fetch;
  now: () => number;
  ledger: Ledger;
}

function providersFor(order: readonly DecisionProviderId[], openrouterModels: readonly string[] | undefined): DecisionProvider[] {
  return order.map((id) => {
    const provider = DECISION_PROVIDERS.find((p) => p.id === id)!;
    return id === "openrouter" && openrouterModels !== undefined ? { ...provider, models: openrouterModels } : provider;
  });
}

function contextOf(deps: { fetchImpl?: typeof fetch; now?: () => number; ledger?: Ledger }): Context {
  // Without a shared ledger the router keeps its own, so cooldowns and streaks follow one set of rules either way.
  return { fetchImpl: deps.fetchImpl ?? fetch, now: deps.now ?? Date.now, ledger: deps.ledger ?? new Ledger(":memory:") };
}

/** A 2xx reply: answers, or a body that carries an error in place of them (OpenRouter may send a 429 that way). */
function readOk(
  provider: DecisionProvider,
  reply: HttpReply,
  set: QuestionSet<unknown>,
  ts: number,
): { type: "answers"; answers: Answers } | ProviderFailure {
  const normalized = normalizeAnswers(set.questions, reply.json);
  if (normalized === null) {
    const embedded = (reply.json as { error?: { code?: unknown } } | null)?.error?.code;
    if (typeof embedded === "number" && embedded >= 400) return provider.failure({ ...reply, status: embedded }, ts);
    return { type: "failed", transient: true, detail: `reply carries no answers: ${reply.text.replace(/\s+/g, " ").slice(0, 120)}` };
  }
  const asked = Object.keys(set.questions).length;
  if (asked > 0 && normalized.refused === asked) return { type: "blocked", detail: "every question was refused" };
  return { type: "answers", answers: normalized.answers };
}

/**
 * One request to one model of one provider, written to the ledger at cost 1. `rest` false records the call without
 * the cooldown it would cause (the key check on the onboarding page).
 */
async function attempt(
  ctx: Context,
  provider: DecisionProvider,
  model: string,
  key: string,
  set: QuestionSet<unknown>,
  query: string,
  signal: AbortSignal,
  attemptMs: number,
  rest: boolean,
): Promise<Attempt> {
  const timer = new AbortController();
  const handle = setTimeout(() => timer.abort(), attemptMs);
  const started = ctx.now();
  const { headers, body } = provider.request(model, set, key);
  let reply: Awaited<ReturnType<typeof postDecision>>;
  try {
    reply = await postDecision(provider.endpoint, { fetchImpl: ctx.fetchImpl, headers, body, signal: AbortSignal.any([signal, timer.signal]) });
  } finally {
    clearTimeout(handle);
  }
  const ts = ctx.now();
  const latencyMs = Math.max(0, ts - started);
  const settle = (outcome: CallOutcome, result: Outcome | null): void =>
    settleCall(
      ctx.ledger,
      { id: provider.ledgerId, budget: provider.budget },
      { ts, backend: provider.ledgerId, outcome, latencyMs, cost: 1, queryHash: hashQuery(query) },
      result,
      { applyCooldown: rest },
    );

  let failure: ProviderFailure;
  if ("type" in reply) {
    if (signal.aborted) {
      settle("aborted", null);
      return { type: "aborted" };
    }
    failure = timer.signal.aborted ? { type: "failed", transient: true, detail: `no answer within ${attemptMs} ms` } : reply;
  } else {
    const read = reply.status >= 200 && reply.status < 300 ? readOk(provider, reply, set, ts) : provider.failure(reply, ts);
    if (read.type === "answers") {
      settle("hits", null);
      return { type: "answered", answers: read.answers, latencyMs };
    }
    failure = read;
  }

  switch (failure.type) {
    case "blocked":
      // About this text, not the provider: no cooldown, and the row ends every streak.
      settle("blocked", null);
      return { type: "next-provider", detail: failure.detail };
    case "next-model":
      // The upstream pool is shared by every caller and spends none of this account's allowance: no cooldown, and
      // recorded as `busy` so it never counts toward the throttle ladder.
      settle("busy", null);
      return { type: "next-model", detail: failure.detail };
    default:
      settle(failure.type, failure);
      return { type: "next-provider", detail: failure.detail };
  }
}

function resting(ctx: Context, provider: DecisionProvider, now: number): boolean {
  try {
    if (ctx.ledger.cooldown(provider.ledgerId, now) !== null) return true;
    return ctx.ledger.budgetLeft({ id: provider.ledgerId, budget: provider.budget }, now) === 0;
  } catch {
    // A ledger that cannot be read never keeps a provider from answering.
    return false;
  }
}

export function createDecisionRouter(keys: KeyStore, deps: DecisionRouterDeps = {}): DecisionEngine {
  const ctx = contextOf(deps);
  const providers = providersFor(deps.order ?? DECISION_PROVIDER_IDS, deps.openrouterModels);
  const attemptMs = deps.attemptMs ?? ATTEMPT_MS;
  const keyOf = (provider: DecisionProvider): string | undefined => {
    const key = keys.get(provider.keyName);
    return key === undefined || key === "" ? undefined : key;
  };

  async function ask<T>(set: QuestionSet<T>, query: string, signal: AbortSignal): Promise<{ verdict: T; latencyMs: number; source: DecisionSource } | null> {
    for (const provider of providers) {
      if (signal.aborted) return null;
      const key = keyOf(provider);
      if (key === undefined || resting(ctx, provider, ctx.now())) continue;
      for (const model of provider.models) {
        const result = await attempt(ctx, provider, model, key, set, query, signal, attemptMs, true);
        if (result.type === "aborted") return null;
        if (result.type === "next-provider") break;
        if (result.type === "answered") {
          const verdict = set.read(result.answers);
          return verdict === null ? null : { verdict, latencyMs: result.latencyMs, source: { provider: provider.id, model } };
        }
      }
    }
    return null;
  }

  return {
    enabled: () => providers.some((p) => keyOf(p) !== undefined),

    async classify(query, now, signal) {
      const res = await ask(classifyQuestions(query, now), query, signal);
      return res === null ? null : { ...res.verdict, latencyMs: res.latencyMs, source: res.source };
    },

    async gate(query, hits, newName, signal, options) {
      if (hits.length === 0) return null;
      const res = await ask(gateQuestions(query, hits, newName, options?.suspicious), query, signal);
      return res === null ? null : { ...res.verdict, latencyMs: res.latencyMs, source: res.source };
    },

    async screen(texts, signal) {
      if (texts.length === 0) return null;
      const res = await ask(screenQuestions(texts), texts.join("\n"), signal);
      return res === null ? null : { ...res.verdict, latencyMs: res.latencyMs, source: res.source };
    },

    async warm() {
      const endpoints = new Set(providers.filter((p) => keyOf(p) !== undefined).map((p) => p.endpoint));
      await Promise.all([...endpoints].map((endpoint) => warmConnection(endpoint, ctx.fetchImpl)));
    },
  };
}

const PROBE_SET: QuestionSet<unknown> = {
  context: "Water boils at 100 degrees Celsius at sea level.",
  questions: { check: { type: "noul", instructions: "Does the text state a boiling point for water?" } },
  read: (answers) => answers.check,
};

export interface ProbeDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  ledger?: Ledger;
  openrouterModels?: readonly string[];
  signal?: AbortSignal;
}

/**
 * One real one-question call for the onboarding page's Test button (SPEC "Key onboarding page"): written to the
 * ledger as spend, with no cooldown, so a key fixed a minute later is not left resting.
 */
export async function probeDecisionProvider(
  id: DecisionProviderId,
  keys: KeyStore,
  deps: ProbeDeps = {},
): Promise<{ ok: true; model: string; latencyMs: number } | { ok: false; detail: string }> {
  const ctx = contextOf(deps);
  const provider = providersFor([id], deps.openrouterModels)[0]!;
  const key = keys.get(provider.keyName);
  if (key === undefined || key === "") return { ok: false, detail: `${provider.keyName} is not set` };
  const signal = deps.signal ?? AbortSignal.timeout(PROBE_MS);
  let detail = "no model to try";
  for (const model of provider.models) {
    const result = await attempt(ctx, provider, model, key, PROBE_SET, "decision key check", signal, PROBE_MS, false);
    if (result.type === "answered") return { ok: true, model, latencyMs: result.latencyMs };
    if (result.type === "aborted") return { ok: false, detail: `no answer within ${PROBE_MS} ms` };
    detail = result.detail;
    if (result.type === "next-provider") break;
  }
  return { ok: false, detail };
}
