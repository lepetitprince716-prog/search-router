// Mutation testing of the modules where a slip costs the most (tools/check/mutation.json): each operator, literal and
// SQL comparison of a module is changed in turn, in copies of the project, and the tests named for the module run
// against the change. A mutant they let pass is a failure, unless the allowlist says why it cannot change behaviour.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { dependencyGraph } from "./affected.ts";
import { lineOf, scan } from "./source.ts";

export interface Target {
  file: string;
  tests: string[];
  /** Declarations to mutate inside (a function or a `const`), or `{ blockOf }`: from a declaration to the end of its block. Absent: the whole file. */
  regions?: (string | { blockOf: string })[];
  /** Also mutate the comparisons in the file's SQL strings. */
  sql?: boolean;
}

export interface Allowed {
  file: string;
  /** The mutated line as it reads in the source, without its indentation. */
  line: string;
  from: string;
  to: string;
  /** Which of the line's sites with the same change, counted from 1. */
  nth: number;
  reason: string;
}

export interface Config {
  targets: Target[];
  allowed: Allowed[];
}

export interface Mutant {
  file: string;
  start: number;
  end: number;
  from: string;
  to: string;
  line: number;
  text: string;
  nth: number;
}

export function parseConfig(text: string): Config {
  const raw = JSON.parse(text) as { targets?: unknown; allowed?: unknown };
  if (!Array.isArray(raw.targets) || raw.targets.length === 0) throw new Error("mutation.json: targets must be a non-empty list");
  const targets = raw.targets as Target[];
  for (const t of targets) {
    if (typeof t.file !== "string" || !Array.isArray(t.tests) || t.tests.length === 0) throw new Error(`mutation.json: a target needs a file and its tests (${JSON.stringify(t)})`);
  }
  const allowed = (raw.allowed ?? []) as Allowed[];
  if (!Array.isArray(allowed)) throw new Error("mutation.json: allowed must be a list");
  for (const a of allowed) {
    if (!targets.some((t) => t.file === a.file)) throw new Error(`mutation.json: allowed entry for ${a.file}, which is not a target`);
    if (typeof a.line !== "string" || typeof a.from !== "string" || typeof a.to !== "string" || !Number.isInteger(a.nth) || a.nth < 1) {
      throw new Error(`mutation.json: allowed entry needs line, from, to and nth (${JSON.stringify(a)})`);
    }
    if (typeof a.reason !== "string" || a.reason.trim().length < 20) throw new Error(`mutation.json: allowed entry for ${a.file} "${a.line}" needs a reason of 20 characters or more`);
  }
  return { targets, allowed };
}

/** Offsets [start, end) of the declarations a target names, in the masked source. */
export function regionRanges(masked: string, regions: Target["regions"], file: string): [number, number][] {
  if (regions === undefined) return [[0, masked.length]];
  return regions.map((region) => {
    const name = typeof region === "string" ? region : region.blockOf;
    const found = [...masked.matchAll(new RegExp(`\\b(?:(function)\\s+${name}\\s*[(<]|(?:const|let)\\s+${name}\\s*[:=])`, "g"))];
    if (found.length !== 1) throw new Error(`${file}: region "${name}" is declared ${found.length} times, not once`);
    const start = found[0]!.index;
    const isFunction = found[0]![1] !== undefined;
    let depth = 0;
    let inBody = false;
    for (let i = start; i < masked.length; i++) {
      const c = masked[i]!;
      if (c === "(" || c === "[" || c === "{") {
        if (c === "{" && depth === 0 && isFunction) inBody = true;
        depth++;
      } else if (c === ")" || c === "]" || c === "}") {
        depth--;
        if (typeof region !== "string" && depth < 0) return [start, i];
        if (typeof region === "string" && isFunction && inBody && depth === 0) return [start, i + 1];
      } else if (c === ";" && depth === 0 && typeof region === "string" && !isFunction) {
        return [start, i + 1];
      }
    }
    throw new Error(`${file}: region "${name}" has no end`);
  });
}

interface Rule {
  pattern: RegExp;
  to: (match: string) => string;
}

const swap = (a: string, b: string) => (m: string) => (m === a ? b : a);
const CODE_RULES: Rule[] = [
  { pattern: /===|!==/g, to: swap("===", "!==") },
  { pattern: /&&|\|\|/g, to: swap("&&", "||") },
  // Only with blanks on both sides: a comparison, never a type argument or an arrow.
  { pattern: /(?<=\s)(?:<=|>=|<|>)(?=\s)/g, to: (m) => ({ "<": "<=", "<=": "<", ">": ">=", ">=": ">" })[m]! },
  { pattern: /(?<=\s)[-+*/](?=\s)/g, to: (m) => ({ "+": "-", "-": "+", "*": "/", "/": "*" })[m]! },
  { pattern: /\+=|-=/g, to: swap("+=", "-=") },
  { pattern: /\b(?:true|false)\b/g, to: swap("true", "false") },
  { pattern: /(?<![\w$.])\d[\d_]*(?![\w$.])/g, to: (m) => integerMutant(Number(m.replaceAll("_", ""))) },
  { pattern: /\bMath\.(?:max|min|ceil|floor)\b/g, to: (m) => ({ "Math.max": "Math.min", "Math.min": "Math.max", "Math.ceil": "Math.floor", "Math.floor": "Math.ceil" })[m]! },
];
const SQL_RULES: Rule[] = [
  { pattern: /(?<= )(?:>=|<=|!=|<|>)(?= )/g, to: (m) => ({ ">=": ">", ">": ">=", "<": "<=", "<=": "<", "!=": "=" })[m]! },
  { pattern: /\b(?:MAX|MIN)(?=\()/g, to: swap("MAX", "MIN") },
  { pattern: /\b(?:DESC|ASC)\b/g, to: swap("DESC", "ASC") },
  { pattern: /\bAND\b/g, to: () => "OR" },
];
const SQL_STATEMENT = /\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE)\b/;
/** A line that only writes to stderr: how a message is cut or worded is not behaviour a caller relies on. */
const STDERR_LINE = /\bconsole\.(?:error|warn)\(/;

export function integerMutant(value: number): string {
  return value === 1 ? "0" : value === 0 ? "1" : String(value + 1);
}

/** Every mutant of a target's source, before the check that it parses and changes the emitted code. */
export function candidates(src: string, target: Target): Mutant[] {
  const { masked, strings } = scan(src);
  const ranges = regionRanges(masked, target.regions, target.file);
  const inRegion = (offset: number) => ranges.some(([s, e]) => offset >= s && offset < e);
  const lineTexts = src.split("\n");
  const mutants: Mutant[] = [];
  const add = (start: number, from: string, to: string) => {
    if (!inRegion(start)) return;
    const line = lineOf(src, start);
    const text = lineTexts[line - 1]!.trim();
    if (STDERR_LINE.test(text)) return;
    mutants.push({ file: target.file, start, end: start + from.length, from, to, line, text, nth: 0 });
  };
  for (const rule of CODE_RULES) for (const m of masked.matchAll(rule.pattern)) add(m.index, m[0], rule.to(m[0]));
  if (target.sql === true) {
    for (const span of strings) {
      const text = src.slice(span.start, span.end);
      if (!SQL_STATEMENT.test(text)) continue;
      for (const rule of SQL_RULES) for (const m of text.matchAll(rule.pattern)) add(span.start + m.index, m[0], rule.to(m[0]));
    }
  }
  mutants.sort((a, b) => a.start - b.start || a.from.localeCompare(b.from));
  const sites = new Map<string, number>();
  for (const m of mutants) {
    const site = `${m.line}\0${m.from}\0${m.to}`;
    m.nth = (sites.get(site) ?? 0) + 1;
    sites.set(site, m.nth);
  }
  return mutants;
}

export const applyMutant = (src: string, m: Mutant): string => src.slice(0, m.start) + m.to + src.slice(m.end);

/** The candidates that parse and change the code Bun runs; a change to a type alone is not a mutant. */
export function mutantsOf(src: string, target: Target): Mutant[] {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const emitted = transpiler.transformSync(src);
  return candidates(src, target).filter((m) => {
    try {
      return transpiler.transformSync(applyMutant(src, m)) !== emitted;
    } catch {
      return false;
    }
  });
}

export interface Verdict {
  file: string;
  line: number;
  text: string;
  from: string;
  to: string;
  nth: number;
  killed: boolean;
}

/** Survivors the allowlist does not explain, and allowlist entries no survivor matches any more. */
export function judge(verdicts: readonly Verdict[], allowed: readonly Allowed[]): { failures: string[]; allowedCount: number } {
  const matches = (a: Allowed, v: Verdict) => a.file === v.file && a.line === v.text && a.from === v.from && a.to === v.to && a.nth === v.nth;
  const site = (v: { from: string; to: string; nth: number }) => `'${v.from}' -> '${v.to}'${v.nth > 1 ? ` (#${v.nth} on the line)` : ""}`;
  const failures: string[] = [];
  let allowedCount = 0;
  for (const v of verdicts.filter((x) => !x.killed)) {
    if (allowed.some((a) => matches(a, v))) allowedCount++;
    else failures.push(`${v.file}:${v.line}: ${site(v)} survived: ${v.text}`);
  }
  for (const a of allowed) {
    const matched = verdicts.filter((v) => !v.killed && matches(a, v)).length;
    if (matched === 0) failures.push(`allowed entry no longer matches a surviving mutant: ${a.file}: ${site(a)} in "${a.line}"`);
    // Two lines that read the same: one entry would allow both, and so any copy of the line added later.
    if (matched > 1) failures.push(`allowed entry matches ${matched} surviving mutants on lines that read the same: ${a.file}: ${site(a)} in "${a.line}"`);
  }
  return { failures, allowedCount };
}

const SHARED = ["package.json", "bun.lock", "bunfig.toml", "tsconfig.json"];

/**
 * What a target's results depend on: this tool and every module beside it (source.ts decides which mutants exist), the
 * target's entry, the module, its tests and every file they import.
 */
export function cacheKey(root: string, target: Target, graph: Map<string, string[]>): string {
  const files = new Set<string>(SHARED);
  const queue = [target.file, ...target.tests];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (files.has(file)) continue;
    files.add(file);
    queue.push(...(graph.get(file) ?? []));
  }
  const testing = join(root, "src", "testing");
  if (existsSync(testing)) for (const f of readdirSync(testing, { withFileTypes: true })) if (f.isFile()) files.add(`src/testing/${f.name}`);
  const hash = createHash("sha256").update(JSON.stringify(target));
  for (const name of readdirSync(import.meta.dir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts")).sort()) {
    hash.update(`\0${name}\0`).update(readFileSync(join(import.meta.dir, name)));
  }
  for (const file of [...files].sort()) {
    const path = join(root, file);
    hash.update(`\0${file}\0`).update(existsSync(path) ? readFileSync(path) : "");
  }
  return hash.digest("hex");
}

// What the targets' tests can import. Never `private/`: it is not exported, and mono never copies its canary.
const COPIED = ["src", "eval", "tools", ...SHARED];
const PRELOAD = "mutation-preload.ts";

/** A copy of the project to mutate, refreshed from the original; property tests in it draw the same inputs every run. */
function prepareCopy(root: string, dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const entry of COPIED) if (existsSync(join(root, entry))) cpSync(join(root, entry), join(dir, entry), { recursive: true, force: true });
  if (!existsSync(join(dir, "node_modules"))) symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, PRELOAD), 'import fc from "fast-check";\n\nfc.configureGlobal({ seed: 1 });\n');
}

const running = new Set<ChildProcess>();

/** Kills the whole process group of `child`, which may have ended a moment ago. */
function killGroup(child: ChildProcess): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

function stopAll(): void {
  for (const child of running) killGroup(child);
}

/** Runs the tests in a copy; a run past `limitMs` is stopped with its whole process group and does not pass. */
function runTests(copy: string, tests: readonly string[], limitMs: number, capture = false): Promise<{ passed: boolean; timedOut: boolean; ms: number; output: string }> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn("bun", ["test", "--bail", "--preload", `./${PRELOAD}`, ...tests.map((t) => `./${t}`)], {
      cwd: copy,
      detached: true,
      stdio: capture ? ["ignore", "pipe", "pipe"] : "ignore",
    });
    running.add(child);
    let output = "";
    child.stdout?.on("data", (d: Buffer) => (output += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (output += d.toString()));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, limitMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      running.delete(child);
      reject(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      running.delete(child);
      resolve({ passed: !timedOut && code === 0, timedOut, ms: performance.now() - started, output: timedOut ? `${output}\n(stopped after ${limitMs} ms)` : output });
    });
  });
}

interface CachedTarget {
  key: string;
  verdicts: Verdict[];
}

export async function checkMutation(root: string, logDir: string): Promise<{ failures: string[]; note: string; log: string }> {
  const config = parseConfig(readFileSync(join(import.meta.dir, "mutation.json"), "utf8"));
  const cachePath = join(logDir, "mutation-cache.json");
  const cache = (existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : {}) as Record<string, CachedTarget>;
  const graph = dependencyGraph(root);
  const workers = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
  const copies = Array.from({ length: workers }, (_, i) => join(logDir, "mutate", `copy-${i}`));
  const log: string[] = [`${workers} worker(s)`];
  const failures: string[] = [];
  const verdicts: Verdict[] = [];
  /** Targets with verdicts: a target whose own tests fail is reported as that, not as every allowed entry of it gone stale. */
  const judged = new Set<string>();
  let cachedTargets = 0;

  const onSignal = () => {
    stopAll();
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    let prepared = false;
    for (const target of config.targets) {
      const key = cacheKey(root, target, graph);
      const hit = cache[target.file];
      if (hit !== undefined && hit.key === key) {
        cachedTargets++;
        verdicts.push(...hit.verdicts);
        judged.add(target.file);
        log.push(`${target.file}: cached, ${hit.verdicts.length} mutants`);
        continue;
      }
      const src = readFileSync(join(root, target.file), "utf8");
      const mutants = mutantsOf(src, target);
      if (!prepared) {
        for (const copy of copies) prepareCopy(root, copy);
        prepared = true;
      }
      const baseline = await runTests(copies[0]!, target.tests, 600_000, true);
      if (!baseline.passed) {
        failures.push(`${target.file}: its tests fail without a mutant`);
        log.push(`${target.file}: baseline failed\n${baseline.output}`);
        continue;
      }
      const limitMs = Math.round(4 * baseline.ms + 5000);
      log.push(`${target.file}: ${mutants.length} mutants, baseline ${Math.round(baseline.ms)} ms, limit ${limitMs} ms`);
      const results: Verdict[] = new Array(mutants.length);
      const record = (i: number, run: { passed: boolean; timedOut: boolean; ms: number }, again: boolean) => {
        const m = mutants[i]!;
        results[i] = { file: m.file, line: m.line, text: m.text, from: m.from, to: m.to, nth: m.nth, killed: !run.passed };
        const how = run.passed ? "SURVIVED" : run.timedOut ? "killed by the time limit" : "killed";
        log.push(`  ${m.file}:${m.line} #${m.nth} '${m.from}' -> '${m.to}' ${how} in ${Math.round(run.ms)} ms${again ? " (second run, alone)" : ""}`);
      };
      const tryMutant = async (copy: string, i: number, limit: number) => {
        const path = join(copy, target.file);
        writeFileSync(path, applyMutant(src, mutants[i]!));
        try {
          return await runTests(copy, target.tests, limit);
        } finally {
          writeFileSync(path, src);
        }
      };
      const slow: number[] = [];
      let next = 0;
      await Promise.all(
        copies.map(async (copy) => {
          while (next < mutants.length) {
            const i = next++;
            const run = await tryMutant(copy, i, limitMs);
            if (run.timedOut) slow.push(i);
            else record(i, run, false);
          }
        }),
      );
      // A busy machine can push a run past the limit, and a stop would count the mutant as caught when its tests pass.
      // Only a mutant whose tests run past twice the limit again, alone, counts as caught by it.
      for (const i of slow.sort((a, b) => a - b)) record(i, await tryMutant(copies[0]!, i, 2 * limitMs), true);
      // A test that fails only under load catches a mutant at an allowed site and would fail the check for an entry that
      // still holds: such a catch counts once it happens again in a run alone.
      const allowedSites = config.allowed.filter((a) => a.file === target.file);
      for (let i = 0; i < results.length; i++) {
        const v = results[i]!;
        if (v.killed && allowedSites.some((a) => a.line === v.text && a.from === v.from && a.to === v.to && a.nth === v.nth)) {
          record(i, await tryMutant(copies[0]!, i, 2 * limitMs), true);
        }
      }
      cache[target.file] = { key, verdicts: results };
      verdicts.push(...results);
      judged.add(target.file);
    }
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    mkdirSync(logDir, { recursive: true });
    writeFileSync(cachePath, JSON.stringify(cache));
  }

  const verdict = judge(verdicts, config.allowed.filter((a) => judged.has(a.file)));
  failures.push(...verdict.failures);
  const killed = verdicts.filter((v) => v.killed).length;
  const note = `${verdicts.length} mutants, ${killed} killed, ${verdict.allowedCount} allowed, cached ${cachedTargets}/${config.targets.length} targets`;
  return { failures, note, log: log.join("\n") };
}
