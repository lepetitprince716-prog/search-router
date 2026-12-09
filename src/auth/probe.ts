// The onboarding page's Test button (SPEC "Key onboarding page"): one real call with the key of one catalog provider.
// The call is written to the ledger as spend and never sets a cooldown, so a key fixed a minute later is not left resting.
import { probeDecisionProvider, PROBE_MS } from "../decision/router.ts";
import { isDecisionProviderId } from "../decision/provider.ts";
import { catalogEntry, type CatalogEntry } from "../keys/catalog.ts";
import type { KeyStore } from "../keys/store.ts";
import { hashQuery, type Ledger } from "../ledger/store.ts";
import type { Backend, Outcome, ReadOutcome, SearchRequest } from "../outcome.ts";
import { classify } from "../query/classify.ts";
import type { Reader } from "../read/reader.ts";
import { settleCall } from "../route/cooldown.ts";
import type { Probe, ProbeResult } from "./server.ts";

export const PROBE_URL = "https://example.com/";

/**
 * Queries a backend is strong for and that should always find something, tried in order: the first one whose kind is
 * among the backend's specialties and that its `fit` accepts is sent. A general backend with no such query gets the last.
 */
export const PROBE_QUERIES: readonly string[] = [
  "北京故宫博物院开放时间",
  "React hooks API reference",
  "ripgrep github repository",
  "TypeError: Cannot read properties of undefined",
  "attention is all you need paper",
  "alternatives to Wikipedia",
  "Python programming language",
];

export interface ProbeDeps {
  keys: KeyStore;
  ledger: Ledger;
  backends: readonly Backend[];
  readers: readonly Reader[];
  /** For the decision providers; backends and readers carry their own. */
  fetchImpl?: typeof fetch;
  openrouterModels?: readonly string[];
  now?: () => number;
  timeoutMs?: number;
}

export function probeQuery(backend: Backend, now: number): string {
  const fits = PROBE_QUERIES.find((query) => {
    const classification = classify(query, new Date(now));
    if (!backend.specialties.includes(classification.kind)) return false;
    return backend.fit?.(probeRequest(query), classification) ?? true;
  });
  return fits ?? PROBE_QUERIES[PROBE_QUERIES.length - 1]!;
}

function probeRequest(query: string): SearchRequest {
  return { query, need: "quick", after: null, site: null, newName: null, maxResults: 1 };
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

function failureDetail(outcome: Exclude<Outcome | ReadOutcome, { type: "hits" | "empty" | "page" }>): string {
  return `${outcome.type}: ${outcome.detail}`;
}

async function probeSearch(entry: CatalogEntry, deps: ProbeDeps): Promise<ProbeResult> {
  const backend = entry.covers.map((id) => deps.backends.find((b) => b.id === id)).find((b) => b !== undefined);
  if (backend === undefined) return { ok: false, detail: `no search backend uses ${entry.key}` };
  const clock = deps.now ?? Date.now;
  const query = probeQuery(backend, clock());
  const request = probeRequest(query);
  const started = clock();
  let outcome: Outcome;
  try {
    outcome = await backend.search(request, AbortSignal.timeout(deps.timeoutMs ?? PROBE_MS));
  } catch (error) {
    outcome = { type: "failed", transient: true, detail: `the backend threw: ${String(error).slice(0, 160)}` };
  }
  const ts = clock();
  const latencyMs = Math.max(0, ts - started);
  const answered = outcome.type === "hits" || outcome.type === "empty";
  // A paid backend bills only an answered call, as in a search.
  const cost = backend.budget.type === "paid" && !answered ? 0 : backend.costOf(request);
  settleCall(
    deps.ledger,
    backend,
    { ts, backend: backend.id, outcome: outcome.type, latencyMs, cost, queryHash: hashQuery(query) },
    outcome,
    { applyCooldown: false },
  );
  switch (outcome.type) {
    case "hits":
      return { ok: true, detail: `${backend.id}: ${plural(outcome.hits.length, "result")} for "${query}" in ${latencyMs} ms` };
    case "empty":
      return { ok: true, detail: `${backend.id}: the key was accepted, but "${query}" found nothing (${latencyMs} ms)` };
    default:
      return { ok: false, detail: `${backend.id}: ${failureDetail(outcome)} (${latencyMs} ms)` };
  }
}

async function probeRead(entry: CatalogEntry, deps: ProbeDeps): Promise<ProbeResult> {
  const reader = entry.covers.map((id) => deps.readers.find((r) => r.id === id)).find((r) => r !== undefined);
  if (reader === undefined) return { ok: false, detail: `no reader uses ${entry.key}` };
  const clock = deps.now ?? Date.now;
  const started = clock();
  let outcome: ReadOutcome;
  try {
    outcome = await reader.read(PROBE_URL, AbortSignal.timeout(deps.timeoutMs ?? PROBE_MS));
  } catch (error) {
    outcome = { type: "failed", transient: true, detail: `the reader threw: ${String(error).slice(0, 160)}` };
  }
  const ts = clock();
  const latencyMs = Math.max(0, ts - started);
  settleCall(
    deps.ledger,
    reader,
    { ts, backend: reader.id, outcome: outcome.type === "page" ? "hits" : outcome.type, latencyMs, cost: 1, queryHash: hashQuery(PROBE_URL) },
    outcome.type === "page" ? null : outcome,
    { applyCooldown: false },
  );
  if (outcome.type === "page") return { ok: true, detail: `${reader.id}: read ${PROBE_URL} (${plural(outcome.page.text.length, "character")}) in ${latencyMs} ms` };
  return { ok: false, detail: `${reader.id}: ${failureDetail(outcome)} (${latencyMs} ms)` };
}

async function probeDecision(entry: CatalogEntry, deps: ProbeDeps): Promise<ProbeResult> {
  if (!isDecisionProviderId(entry.id)) return { ok: false, detail: `${entry.id} is not a decision provider` };
  const result = await probeDecisionProvider(entry.id, deps.keys, {
    ledger: deps.ledger,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(deps.openrouterModels === undefined ? {} : { openrouterModels: deps.openrouterModels }),
    ...(deps.timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(deps.timeoutMs) }),
  });
  return result.ok ? { ok: true, detail: `${result.model} answered in ${result.latencyMs} ms` } : result;
}

/** The probe for `startAuthServer`: `id` is a catalog id. A search or read key is checked only when it is set. */
export function createProbe(deps: ProbeDeps): Probe {
  return async (id) => {
    const entry = catalogEntry(id);
    if (entry === undefined) return { ok: false, detail: `unknown provider "${id}"` };
    if (entry.role === "decision") return probeDecision(entry, deps);
    if ((deps.keys.get(entry.key) ?? "") === "") return { ok: false, detail: `${entry.key} is not set` };
    return entry.role === "search" ? probeSearch(entry, deps) : probeRead(entry, deps);
  };
}
