// The long-lived parts of a process, built once: backends, readers, the ledger and the settings. The MCP server
// and the background process keep one for their lifetime; the CLI builds one per command.
import { allBackends } from "../backends/registry.ts";
import { createDecisionRouter } from "../decision/router.ts";
import type { DecisionProviderId } from "../decision/provider.ts";
import { parseDecisionProviders, parseOpenRouterModels } from "../decision/settings.ts";
import { processKeyStore } from "../keys/store.ts";
import { ledgerPath } from "../ledger/home.ts";
import { startRetention } from "../ledger/retention.ts";
import { Ledger, openLedger } from "../ledger/store.ts";
import type { SearchRequest, SearchResponse } from "../outcome.ts";
import { defaultReaders, readWith, type ReadResponse } from "../read/read.ts";
import { parseDecision, parseExecConfig, parsePaid, type DecisionMode } from "../route/config.ts";
import type { ExecConfig } from "../route/execute.ts";
import { DEFAULT_CACHE_TTL_S, parseCacheTtl, withAnswerCache } from "../route/cache.ts";
import { parseFaults, type Faults } from "../route/faults.ts";
import { search } from "../route/search.ts";

type Vars = Readonly<Record<string, string | undefined>>;

/** What answers a search or a read. Implemented by a `Runtime`, by test doubles, and by the background process's client. */
/** `noCache`: answer without the answer cache (the fresh answer is still kept). */
export interface AnswerOptions {
  noCache?: boolean;
}

export interface Answerer {
  search(request: SearchRequest, options?: AnswerOptions): Promise<SearchResponse>;
  read(url: string, maxChars?: number, options?: AnswerOptions): Promise<ReadResponse>;
}

/** The settings variables, read by name. Only these are read; the environment is never listed. */
export function processVars(): Record<string, string | undefined> {
  return {
    SEARCH_ROUTER_HOME: process.env.SEARCH_ROUTER_HOME,
    SEARCH_ROUTER_FAULTS: process.env.SEARCH_ROUTER_FAULTS,
    SEARCH_ROUTER_HEDGE_MS: process.env.SEARCH_ROUTER_HEDGE_MS,
    SEARCH_ROUTER_CALL_TIMEOUT_MS: process.env.SEARCH_ROUTER_CALL_TIMEOUT_MS,
    SEARCH_ROUTER_DEADLINE_MS: process.env.SEARCH_ROUTER_DEADLINE_MS,
    SEARCH_ROUTER_PAID: process.env.SEARCH_ROUTER_PAID,
    SEARCH_ROUTER_DECISION: process.env.SEARCH_ROUTER_DECISION,
    SEARCH_ROUTER_DECISION_PROVIDERS: process.env.SEARCH_ROUTER_DECISION_PROVIDERS,
    SEARCH_ROUTER_OPENROUTER_MODELS: process.env.SEARCH_ROUTER_OPENROUTER_MODELS,
    SEARCH_ROUTER_CACHE_TTL_S: process.env.SEARCH_ROUTER_CACHE_TTL_S,
    SEARCH_ROUTER_NO_WARM: process.env.SEARCH_ROUTER_NO_WARM,
    SEARCH_ROUTER_DAEMON: process.env.SEARCH_ROUTER_DAEMON,
    SEARCH_ROUTER_DAEMON_IDLE_MIN: process.env.SEARCH_ROUTER_DAEMON_IDLE_MIN,
  };
}

export interface Settings {
  faults: Faults;
  config: ExecConfig;
  allowPaid: boolean;
  decisionMode?: DecisionMode;
  /** Decision providers in the order they are tried (SPEC "Decision API"); the router's default when absent. */
  decisionOrder?: readonly DecisionProviderId[];
  openrouterModels?: readonly string[];
  /** How long an answer is kept (SPEC "Response"); 0 keeps none. The default when absent. */
  cacheTtlMs?: number;
}

export type ParsedSettings = { ok: true; settings: Settings } | { ok: false; error: string };

export function parseSettings(vars: Vars): ParsedSettings {
  const faults = parseFaults(vars.SEARCH_ROUTER_FAULTS);
  if (!faults.ok) return faults;
  const config = parseExecConfig(vars);
  if (!config.ok) return config;
  const paid = parsePaid(vars);
  if (!paid.ok) return paid;
  const decision = parseDecision(vars);
  if (!decision.ok) return decision;
  const order = parseDecisionProviders(vars.SEARCH_ROUTER_DECISION_PROVIDERS);
  if (!order.ok) return order;
  const models = parseOpenRouterModels(vars.SEARCH_ROUTER_OPENROUTER_MODELS);
  if (!models.ok) return models;
  const cache = parseCacheTtl(vars.SEARCH_ROUTER_CACHE_TTL_S);
  if (!cache.ok) return cache;
  return {
    ok: true,
    settings: {
      faults: faults.faults,
      config: config.config,
      allowPaid: paid.allowPaid,
      decisionMode: decision.decisionMode,
      decisionOrder: order.value,
      openrouterModels: models.value,
      cacheTtlMs: cache.ttlMs,
    },
  };
}

export interface Runtime extends Answerer {
  /** Open connections and sessions in the background so the first search or read finds them warm. */
  warm(): void;
  close(): void;
}

export interface RuntimeOptions {
  /**
   * The MCP server and the background process live for hours: they prune the ledger when they start and once a day
   * after (SPEC "Ledger"). The CLI's own runtime lives for one command and leaves pruning to them.
   */
  longLived?: boolean;
}

export function createRuntime(vars: Vars, settings: Settings, options: RuntimeOptions = {}): Runtime {
  const keys = processKeyStore(vars);
  const backends = allBackends(keys);
  const readers = defaultReaders(keys);
  // Fault drills use an isolated in-memory ledger so simulated quota/throttle faults never poison persistent cooldowns.
  const ledger = settings.faults.size > 0 ? new Ledger(":memory:") : openLedger(ledgerPath(vars));
  const decision =
    settings.decisionMode === "off"
      ? undefined
      : createDecisionRouter(keys, {
          ledger,
          ...(settings.decisionOrder === undefined ? {} : { order: settings.decisionOrder }),
          ...(settings.openrouterModels === undefined ? {} : { openrouterModels: settings.openrouterModels }),
        });
  const stopRetention = options.longLived === true ? startRetention(ledger) : () => {};
  const fresh: Answerer = {
    search: (request) => search(request, { backends, ledger, ...settings, ...(decision === undefined ? {} : { decision }) }),
    read: (url, maxChars) =>
      readWith(url, maxChars, { readers, ledger, faults: settings.faults, config: settings.config, ...(decision === undefined ? {} : { decision }) }),
  };
  // Fault drills exercise the whole path on every call, so they never take a stored answer.
  const ttlMs = settings.cacheTtlMs ?? DEFAULT_CACHE_TTL_S * 1000;
  const answerer = settings.faults.size > 0 || ttlMs === 0 ? fresh : withAnswerCache(fresh, ttlMs);
  return {
    search: (request, answerOptions) => answerer.search(request, answerOptions),
    read: (url, maxChars, answerOptions) => answerer.read(url, maxChars, answerOptions),
    warm() {
      for (const item of [...backends, ...readers]) {
        if (item.enabled?.() === false || item.warm === undefined) continue;
        item.warm().catch((e: unknown) => console.error(`warm ${item.id} failed: ${String(e).slice(0, 160)}`));
      }
      if (decision?.enabled()) {
        decision.warm().catch((e: unknown) => console.error(`warm decision failed: ${String(e).slice(0, 160)}`));
      }
    },
    close() {
      stopRetention();
      ledger.close();
    },
  };
}
