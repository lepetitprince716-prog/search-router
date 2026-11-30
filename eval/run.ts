#!/usr/bin/env bun
// Evaluation (SPEC "Evaluation"): each general backend alone, the router, and the router with its first
// choice forced to quota. One process, connections warmed before timing, a temporary ledger per mode.
// This makes real network calls: 20 queries per mode against free allowances. Run it once, not in a loop.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { allBackends } from "../src/backends/registry.ts";
import type { DecisionEngine } from "../src/decision/engine.ts";
import { createDecisionRouter, DECISION_PROVIDERS } from "../src/decision/router.ts";
import type { KeyStore } from "../src/keys/store.ts";
import { processKeyStore } from "../src/keys/store.ts";
import { ledgerPath, routerHome } from "../src/ledger/home.ts";
import { Ledger } from "../src/ledger/store.ts";
import type { Backend } from "../src/outcome.ts";
import { classify } from "../src/query/classify.ts";
import { parseSearchRequest } from "../src/query/request.ts";
import { parseExecConfig } from "../src/route/config.ts";
import type { Faults } from "../src/route/faults.ts";
import { plan } from "../src/route/plan.ts";
import { search } from "../src/route/search.ts";
import { markdownTable, summarize, type ModeStats, type QueryRecord } from "./report.ts";

const PAUSE_MS = 300;
const QUERIES_FILE = join(import.meta.dir, "queries.jsonl");
/** Modes run when `--modes` is not given. `tavily-keyless` is left out: it is capped per exit address and runs alone only when asked for. */
const DEFAULT_MODES = ["you", "parallel", "router", "drill"];
const USAGE = `usage: bun run eval/run.ts [--limit N] [--modes a,b]   (modes: each general backend id, router, drill; default ${DEFAULT_MODES.join(",")})`;

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

interface EvalQuery {
  id: string;
  kind: string;
  query: string;
}

function parseQueries(text: string): EvalQuery[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, i) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (typeof row.id !== "string" || typeof row.kind !== "string" || typeof row.query !== "string") {
        return fail(`queries.jsonl line ${i + 1}: expected string fields id, kind, query`);
      }
      return { id: row.id, kind: row.kind, query: row.query };
    });
}

interface Mode {
  name: string;
  backends: readonly Backend[];
  /** Force the backend the plan ranks first to `quota` for each query. */
  drill: boolean;
  /** The router modes consult the decision providers that have a key; a backend alone does not. */
  decision: boolean;
}

function buildModes(backends: readonly Backend[]): Mode[] {
  // The run stays inside the free allowances: a paid backend is left out.
  const usable = backends.filter((b) => b.enabled() && b.budget.type !== "paid");
  return [
    ...usable.filter((b) => b.general).map((b): Mode => ({ name: b.id, backends: [b], drill: false, decision: false })),
    { name: "router", backends: usable, drill: false, decision: true },
    { name: "drill", backends: usable, drill: true, decision: true },
  ];
}

export type EvalRecord = QueryRecord & {
  verdict: string;
  forcedQuota: string | null;
  /** What each backend answered, in the order asked, for reading a miss. */
  asked: string[];
};

const PROVIDER_OF_LEDGER_ID = new Map(DECISION_PROVIDERS.map((p) => [p.ledgerId, p.id]));

/** One entry per decision call written to the ledger since `since`, by provider. */
function decisionCallsSince(ledger: Ledger, since: number): string[] {
  return ledger.summary(since).flatMap((row) => {
    const provider = PROVIDER_OF_LEDGER_ID.get(row.backend);
    return provider === undefined ? [] : Array<string>(row.calls).fill(provider);
  });
}

async function runMode(mode: Mode, queries: readonly EvalQuery[], config: ReturnType<typeof parseExecConfig> & { ok: true }, keys: KeyStore): Promise<EvalRecord[]> {
  const home = mkdtempSync(join(tmpdir(), `search-router-eval-${mode.name}-`));
  const shared = mode.drill ? null : new Ledger(ledgerPath({ SEARCH_ROUTER_HOME: home }));
  const records: EvalRecord[] = [];
  try {
    for (const [i, q] of queries.entries()) {
      if (i > 0) await Bun.sleep(PAUSE_MS);
      const parsed = parseSearchRequest({ query: q.query });
      if (!parsed.ok) return fail(`${q.id}: ${parsed.error}`);
      const request = parsed.request;

      // The drill needs a clean ledger per query: the injected quota leaves a cooldown that would
      // otherwise knock the same backend out of every later query, and then of the other one too.
      const ledger = shared ?? new Ledger(ledgerPath({ SEARCH_ROUTER_HOME: join(home, `q${i}`) }));
      try {
        let forced: string | null = null;
        if (mode.drill) {
          const now = Date.now();
          const chosen = plan(classify(request.query, new Date(now)), request, mode.backends, ledger.snapshot(mode.backends, now), now);
          forced = chosen.order[0]?.id ?? null;
        }
        const faults: Faults = forced === null ? new Map() : new Map([[forced, "quota" as const]]);
        const decision: DecisionEngine | undefined = mode.decision ? createDecisionRouter(keys, { ledger }) : undefined;
        const since = Date.now();
        const response = await search(request, { backends: mode.backends, ledger, faults, config: config.config, ...(decision === undefined ? {} : { decision }) });
        records.push({
          id: q.id,
          kind: q.kind,
          query: q.query,
          hitCount: response.hits.length,
          elapsedMs: response.elapsedMs,
          answeredBy: response.hits[0]?.backend ?? null,
          calls: response.coverage.asked.filter((a) => a.backend !== forced).map((a) => a.backend),
          hedges: response.coverage.asked.filter((a) => a.hedged).length,
          decisionCalls: decisionCallsSince(ledger, since),
          gated: response.decision?.gated === true,
          verdict: response.verdict,
          forcedQuota: forced,
          asked: response.coverage.asked.map((a) => `${a.backend}:${a.outcome}:${a.latencyMs}ms`),
        });
        console.error(`[${mode.name}] ${q.id}: ${response.hits.length} hits, ${response.elapsedMs} ms, by ${response.hits[0]?.backend ?? "nobody"}`);
      } finally {
        if (shared === null) ledger.close();
      }
    }
  } finally {
    shared?.close();
    rmSync(home, { recursive: true, force: true });
  }
  return records;
}

async function main(): Promise<void> {
  let values: { limit?: string; modes?: string };
  try {
    values = parseArgs({ args: process.argv.slice(2), options: { limit: { type: "string" }, modes: { type: "string" } }, strict: true }).values;
  } catch (e) {
    return fail(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
  }

  let queries = parseQueries(readFileSync(QUERIES_FILE, "utf8"));
  if (values.limit !== undefined) {
    const n = Number(values.limit);
    if (!/^\d+$/.test(values.limit) || n < 1) return fail(`--limit must be a positive whole number\n${USAGE}`);
    queries = queries.slice(0, n);
  }

  const keys = processKeyStore({ SEARCH_ROUTER_HOME: process.env.SEARCH_ROUTER_HOME });
  const backends = allBackends(keys);
  const available = buildModes(backends);
  const names = values.modes === undefined ? DEFAULT_MODES : values.modes.split(",").map((s) => s.trim());
  const unknown = names.filter((name) => !available.some((m) => m.name === name));
  // A default mode that is not enabled here (a missing key) is left out; one asked for by name is an error.
  if (values.modes !== undefined && unknown.length > 0) {
    return fail(`unknown mode ${unknown.join(", ")}; available: ${available.map((m) => m.name).join(", ")}`);
  }
  const modes = available.filter((m) => names.includes(m.name));
  if (modes.length === 0) return fail(`no mode to run; available: ${available.map((m) => m.name).join(", ")}`);

  // Only these named variables are read; the ledger home is always a fresh temporary directory.
  const config = parseExecConfig({
    SEARCH_ROUTER_HEDGE_MS: process.env.SEARCH_ROUTER_HEDGE_MS,
    SEARCH_ROUTER_CALL_TIMEOUT_MS: process.env.SEARCH_ROUTER_CALL_TIMEOUT_MS,
    SEARCH_ROUTER_DEADLINE_MS: process.env.SEARCH_ROUTER_DEADLINE_MS,
  });
  if (!config.ok) return fail(config.error);

  // Warm every backend a chosen mode uses, so no timed query pays for the first connection.
  const used = new Set(modes.flatMap((m) => m.backends));
  await Promise.all(
    [...used].map((b) =>
      (b.warm?.() ?? Promise.resolve()).catch((e: unknown) => console.error(`warm ${b.id} failed: ${String(e).slice(0, 160)}`)),
    ),
  );

  const results: Record<string, { stats: ModeStats; records: EvalRecord[] }> = {};
  for (const mode of modes) {
    const records = await runMode(mode, queries, config, keys);
    results[mode.name] = { stats: summarize(records), records };
  }

  const table = markdownTable(Object.fromEntries(Object.entries(results).map(([name, r]) => [name, r.stats])));
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  // Run output stays outside the repository, in the router's own folder.
  const base = join(routerHome({ SEARCH_ROUTER_HOME: process.env.SEARCH_ROUTER_HOME }), "eval", stamp);
  mkdirSync(dirname(base), { recursive: true });
  writeFileSync(`${base}.json`, `${JSON.stringify({ finishedAt: new Date().toISOString(), queryCount: queries.length, execConfig: config.config, modes: results }, null, 2)}\n`);
  writeFileSync(`${base}.md`, `# search-router evaluation ${stamp}\n\n${queries.length} queries per mode.\n\n${table}\n`);
  console.log(table);
  console.error(`wrote ${base}.json and ${base}.md`);
}

await main();
