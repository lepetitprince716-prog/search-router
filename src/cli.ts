#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { authCommand, AUTH_USAGE, openInBrowser } from "./auth/command.ts";
import { createProbe } from "./auth/probe.ts";
import { allBackends } from "./backends/registry.ts";
import { answerWithDaemon } from "./daemon/answer.ts";
import { daemonCommand, DAEMON_USAGE } from "./daemon/command.ts";
import { runDaemonProcess } from "./daemon/run.ts";
import { parseIdleMs } from "./daemon/server.ts";
import { DECISION_PROVIDERS } from "./decision/router.ts";
import { parseOpenRouterModels } from "./decision/settings.ts";
import { bypassReason, daemonTarget } from "./daemon/target.ts";
import { isReadResponse, isSearchResponse } from "./daemon/responses.ts";
import { spawnDaemon } from "./daemon/spawn.ts";
import { runningProcesses, statusLines } from "./daemon/status.ts";
import { keyCommand, KEY_USAGE } from "./keys/command.ts";
import { readClipboard, readSecret } from "./keys/input.ts";
import type { KeyStatus } from "./keys/names.ts";
import { processKeyStore } from "./keys/store.ts";
import { ledgerPath, routerHome } from "./ledger/home.ts";
import { decisionRows, doctorRows, ledgerReport, type DecisionRow, type DoctorRow, type LedgerReport } from "./ledger/report.ts";
import { Ledger } from "./ledger/store.ts";
import type { SearchResponse } from "./outcome.ts";
import { parseSearchRequest } from "./query/request.ts";
import { defaultReaders, type ReadResponse } from "./read/read.ts";
import { parseReadRequest } from "./read/request.ts";
import { readView, type AgentReadView } from "./read/view.ts";
import { searchView, type AgentSearchView } from "./route/view.ts";
import { createRuntime, parseSettings, processVars } from "./runtime/runtime.ts";

const USAGE = `usage:
  search <query> [--need quick|verify] [--after YYYY-MM-DD] [--site DOMAIN] [--new-name NAME] [--max N] [--json] [--verbose] [--no-cache] [--no-daemon]
  read <url> [--json] [--verbose] [--max-chars N] [--no-cache] [--no-daemon]
  doctor [--json]
  ledger [--today] [--json]
${DAEMON_USAGE}
${KEY_USAGE}
${AUTH_USAGE}`;

const vars = processVars();

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  switch (command) {
    case "search":
      return runSearch(rest);
    case "read":
      return runRead(rest);
    case "doctor":
      return runDoctor(rest);
    case "ledger":
      return runLedger(rest);
    case "daemon":
      return runDaemon(rest);
    case "key":
      return runKey(rest);
    case "auth":
      return runAuth(rest);
    default:
      return fail(command === undefined ? USAGE : `unknown command "${command}"\n${USAGE}`);
  }
}

function parseFlags<T extends Record<string, { type: "string" | "boolean" }>>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (error) {
    return fail(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  }
}

/** Time allowed for the background process to answer: what the work may take, plus a margin. Past it the caller answers itself. */
const MARGIN_MS = 5000;

async function runSearch(args: string[]): Promise<void> {
  const { values, positionals } = parseFlags(args, {
    need: { type: "string" },
    after: { type: "string" },
    site: { type: "string" },
    "new-name": { type: "string" },
    max: { type: "string" },
    json: { type: "boolean" },
    verbose: { type: "boolean" },
    "no-cache": { type: "boolean" },
    "no-daemon": { type: "boolean" },
  });
  const noCache = values["no-cache"] === true;
  const parsed = parseSearchRequest({
    query: positionals.join(" "),
    need: values.need,
    after: values.after,
    site: values.site,
    newName: values["new-name"],
    maxResults: values.max,
  });
  if (!parsed.ok) return fail(parsed.error);
  const settings = parseSettings(vars);
  if (!settings.ok) return fail(settings.error);

  await answerWithDaemon<SearchResponse>({
    bypass: bypassReason(vars, values["no-daemon"] === true),
    target: daemonTarget(vars),
    ask: {
      path: "/search",
      body: { ...parsed.request, ...(noCache ? { noCache } : {}) },
      accepts: isSearchResponse,
      timeoutMs: settings.settings.config.deadlineMs + MARGIN_MS,
    },
    async inProcess() {
      const runtime = createRuntime(vars, settings.settings);
      try {
        return await runtime.search(parsed.request, { noCache });
      } finally {
        runtime.close();
      }
    },
    print: (response) => console.log(printed(response, searchView, formatSearch, formatSearchView, values)),
    start: spawnDaemon,
  });
}

async function runRead(args: string[]): Promise<void> {
  const { values, positionals } = parseFlags(args, {
    json: { type: "boolean" },
    verbose: { type: "boolean" },
    "max-chars": { type: "string" },
    "no-cache": { type: "boolean" },
    "no-daemon": { type: "boolean" },
  });
  const noCache = values["no-cache"] === true;
  const [target, ...extra] = positionals;
  if (target === undefined || extra.length > 0) return fail(`read takes exactly one URL\n${USAGE}`);
  // The flag arrives as text; digits become a number, anything else goes to the parser as it is and is refused there.
  const maxText = values["max-chars"];
  const parsed = parseReadRequest({ url: target, maxChars: maxText !== undefined && /^\d+$/.test(maxText) ? Number(maxText) : maxText });
  if (!parsed.ok) return fail(parsed.error);
  const { url, maxChars } = parsed;
  const settings = parseSettings(vars);
  if (!settings.ok) return fail(settings.error);

  try {
    await answerWithDaemon<ReadResponse>({
      bypass: bypassReason(vars, values["no-daemon"] === true),
      target: daemonTarget(vars),
      // The readers run one after the other, each under the call timeout.
      ask: {
        path: "/read",
        body: { url, maxChars, ...(noCache ? { noCache } : {}) },
        accepts: isReadResponse,
        timeoutMs: 3 * settings.settings.config.callTimeoutMs + MARGIN_MS,
      },
      async inProcess() {
        const runtime = createRuntime(vars, settings.settings);
        try {
          return await runtime.read(url, maxChars, { noCache });
        } finally {
          runtime.close();
        }
      },
      print: (response) => console.log(printed(response, (r) => readView(r, url), formatRead, formatReadView, values)),
      start: spawnDaemon,
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

async function runDoctor(args: string[]): Promise<void> {
  const { values } = parseFlags(args, { json: { type: "boolean" } });
  const keys = processKeyStore(vars);
  const ledger = new Ledger(ledgerPath(vars));
  try {
    const now = Date.now();
    const backends = doctorRows([...allBackends(keys), ...defaultReaders(keys)], ledger, keys, now);
    const decision = decisionRows(DECISION_PROVIDERS, ledger, keys, now);
    if (values.json) {
      console.log(JSON.stringify({ backends, decision }, null, 2));
      return;
    }
    console.log(formatDoctor(backends, now));
    console.log(formatDecisionRows(decision, now));
    const target = daemonTarget(vars);
    for (const line of statusLines(await runningProcesses(routerHome(vars), target.fingerprint, target.build), Date.now())) {
      console.log(`background process: ${line}`);
    }
  } finally {
    ledger.close();
  }
}

function runLedger(args: string[]): void {
  const { values } = parseFlags(args, { today: { type: "boolean" }, json: { type: "boolean" } });
  const ledger = new Ledger(ledgerPath(vars));
  try {
    const report = ledgerReport(ledger, Date.now(), values.today === true);
    console.log(values.json ? JSON.stringify(report, null, 2) : formatLedger(report, Date.now()));
  } finally {
    ledger.close();
  }
}

async function runDaemon(args: string[]): Promise<void> {
  // Internal: the entry point of the background process itself, started by `spawnDaemon`. Not in the usage text.
  if (args.length === 1 && args[0] === "run") return runDaemonProcess();
  const target = daemonTarget(vars);
  const idle = parseIdleMs(vars.SEARCH_ROUTER_DAEMON_IDLE_MIN);
  const code = await daemonCommand(args, {
    home: routerHome(vars),
    target,
    bypass: bypassReason(vars, false),
    idleError: idle.ok ? null : idle.error,
    spawn: spawnDaemon,
    startWaitMs: 10_000,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    now: Date.now,
  });
  if (code !== 0) process.exit(code);
}

async function runKey(args: string[]): Promise<void> {
  const code = await keyCommand(args, {
    store: processKeyStore(vars),
    env: (name) => process.env[name], // only ever called with the known key names and their aliases
    readSecret,
    readClipboard,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
  if (code !== 0) process.exit(code);
}

async function runAuth(args: string[]): Promise<void> {
  const models = parseOpenRouterModels(vars.SEARCH_ROUTER_OPENROUTER_MODELS);
  if (!models.ok) return fail(models.error);
  const keys = processKeyStore(vars);
  const ledger = new Ledger(ledgerPath(vars));
  let code: number;
  try {
    code = await authCommand(args, {
      keys,
      probe: createProbe({ keys, ledger, backends: allBackends(keys), readers: defaultReaders(keys), openrouterModels: models.value }),
      openUrl: openInBrowser,
      out: (line) => console.log(line),
      err: (line) => console.error(line),
    });
  } finally {
    ledger.close();
  }
  if (code !== 0) process.exit(code);
}

// --- text output -------------------------------------------------------------------------------

/** `--json` prints the agent view as one line, `--verbose` the full response; text is made from the same choice (SPEC "Interfaces"). */
function printed<R, V>(response: R, view: (r: R) => V, full: (r: R) => string, brief: (v: V) => string, flags: { json?: boolean; verbose?: boolean }): string {
  if (flags.verbose === true) return flags.json === true ? JSON.stringify(response, null, 2) : full(response);
  return flags.json === true ? JSON.stringify(view(response)) : brief(view(response));
}

function formatSearchView(v: AgentSearchView): string {
  const lines = [v.cached === true ? `${v.verdict}  (cached)` : v.verdict];
  v.hits.forEach((hit, i) => {
    lines.push(`${i + 1}. ${hit.title}${hit.date === undefined ? "" : `  [${hit.date}]`}`, `   ${hit.url}`, `   ${hit.snippet}`);
  });
  const asked = Object.entries(v.asked);
  lines.push(`asked: ${asked.map(([backend, outcome]) => `${backend} ${outcome}`).join(", ") || "nobody"}`);
  if (v.skipped !== undefined) lines.push(`skipped: ${Object.entries(v.skipped).map(([backend, reason]) => `${backend} (${reason})`).join(", ")}`);
  if (v.warnings !== undefined) lines.push(`warnings: ${v.warnings.join(", ")}`);
  return lines.join("\n");
}

function formatReadView(v: AgentReadView): string {
  if (v.text === undefined) {
    return [`${v.verdict}  ${v.url}`, `asked: ${Object.entries(v.asked ?? {}).map(([reader, outcome]) => `${reader} ${outcome}`).join(", ") || "nobody"}`].join("\n");
  }
  const marks = [v.excerpt === true ? "excerpt" : "", v.truncated === true ? "truncated" : "", v.cached === true ? "cached" : "", ...(v.warnings ?? [])].filter(
    (m) => m !== "",
  );
  return [marks.length === 0 ? v.verdict : `${v.verdict}  (${marks.join(", ")})`, v.title ?? v.url, "", v.text].join("\n");
}

function formatSearch(r: SearchResponse): string {
  const lines = [`${r.verdict}  (${r.elapsedMs} ms, kind ${r.classification.kind})`];
  r.hits.forEach((hit, i) => {
    lines.push(`${i + 1}. ${hit.title}${hit.date === null ? "" : `  [${hit.date}]`}`, `   ${hit.url}`, `   ${hit.snippet}`);
  });
  lines.push(
    `asked: ${r.coverage.asked.map((a) => `${a.backend} ${a.outcome} ${a.latencyMs}ms ${a.hitCount} hits`).join("; ") || "nobody"}`,
  );
  if (r.coverage.skipped.length > 0) lines.push(`skipped: ${r.coverage.skipped.map((s) => `${s.backend} (${s.reason})`).join(", ")}`);
  if (r.warnings.length > 0) lines.push(`warnings: ${r.warnings.join(", ")}`);
  return lines.join("\n");
}

function formatRead(r: ReadResponse): string {
  const asked = r.asked.map((a) => `${a.backend} ${a.outcome} ${a.latencyMs}ms`).join("; ") || "nobody";
  if (r.page === null) return `${r.verdict}  (${r.elapsedMs} ms)\nasked: ${asked}`;
  return [`${r.verdict}  (${r.elapsedMs} ms, via ${r.page.backend})`, r.page.title ?? r.page.url, "", r.page.text, "", `asked: ${asked}`].join("\n");
}

function until(ts: number, now: number): string {
  const minutes = Math.max(0, Math.round((ts - now) / 60_000));
  return `${new Date(ts).toISOString()} (in ${minutes} min)`;
}

function keyText(key: KeyStatus): string {
  return `key ${key.name} ${key.source === "unset" ? "unset" : `from ${key.source}, ${key.length} chars`}`;
}

function formatDoctor(rows: DoctorRow[], now: number): string {
  return rows
    .map((r) => {
      const budget =
        r.budget.usdPerCall !== null
          ? `paid, $${r.budget.usdPerCall} per call`
          : r.budget.limit === null
            ? `${r.budget.type}`
            : `${r.budget.left}/${r.budget.limit} ${r.budget.type} left`;
      const cooldown = r.cooldown === null ? "none" : `${r.cooldown.reason} until ${until(r.cooldown.untilTs, now)}`;
      const latency = r.recentLatencyMs === null ? "no samples" : `${Math.round(r.recentLatencyMs)} ms`;
      const key = r.key === null ? "; key not needed" : `; ${keyText(r.key)}`;
      return `${r.backend}: ${r.enabled ? "enabled" : "disabled"}${key}; cooldown ${cooldown}; budget ${budget}; latency ${latency}`;
    })
    .join("\n");
}

function formatDecisionRows(rows: DecisionRow[], now: number): string {
  return rows
    .map((r) => {
      const last = r.last === null ? "no calls yet" : `last ${r.last.outcome} at ${new Date(r.last.ts).toISOString()}`;
      const cooldown = r.cooldown === null ? "none" : `${r.cooldown.reason} until ${until(r.cooldown.untilTs, now)}`;
      const budget = r.budget.limit === null ? r.budget.type : `${r.budget.left}/${r.budget.limit} ${r.budget.type} left`;
      return `decision ${r.provider}: ${keyText(r.key)}; ${r.callsToday} calls today; ${last}; cooldown ${cooldown}; budget ${budget}`;
    })
    .join("\n");
}

function formatLedger(report: LedgerReport, now: number): string {
  const lines = [report.since === null ? "all calls" : `calls since ${new Date(report.since).toISOString()}`];
  for (const c of report.calls) lines.push(`${c.backend}\t${c.outcome}\t${c.calls} calls\tcost ${c.cost}`);
  if (report.calls.length === 0) lines.push("(none)");
  for (const c of report.cooldowns) lines.push(`cooldown ${c.backend}: ${c.reason} until ${until(c.untilTs, now)}`);
  return lines.join("\n");
}

await main(process.argv.slice(2));
