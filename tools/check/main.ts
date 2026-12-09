// `./check fast` while writing (types, lint, the check-integrity scan, the tests a change can affect) and `./check`
// (full: every test, then mutation testing of the modules in tools/check/mutation.json) before a push and in CI. One
// line when everything passes, one line per failure, the whole output of every step in the log file.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectTests } from "./affected.ts";
import { lintProject } from "./lint.ts";
import { checkMutation } from "./mutate.ts";

const ROOT = join(import.meta.dir, "..", "..");
type Tier = "fast" | "full";

type Result = { status: "passed"; note: string } | { status: "failed"; failures: string[] } | { status: "not-run"; why: string };
interface Step {
  name: string;
  result: Result;
  seconds: number;
  /** What ran and everything it printed, for the log. */
  log: string;
}

interface Ran {
  code: number;
  output: string;
}

async function run(cmd: string[], env: Record<string, string> = {}): Promise<Ran> {
  const proc = Bun.spawn(cmd, { cwd: ROOT, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, output: out + err };
}

function git(args: string[]): string | null {
  const proc = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : null;
}

async function step(name: string, body: () => Promise<{ result: Result; log: string }>): Promise<Step> {
  const started = performance.now();
  try {
    const { result, log } = await body();
    return { name, result, log, seconds: (performance.now() - started) / 1000 };
  } catch (error) {
    const line = `${name} could not run: ${String(error).split("\n")[0]}`;
    return { name, result: { status: "failed", failures: [line] }, log: String(error), seconds: (performance.now() - started) / 1000 };
  }
}

const lines = (text: string): string[] => text.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "");

function typecheck(): Promise<Step> {
  return step("typecheck", async () => {
    const cmd = [join(ROOT, "node_modules", ".bin", "tsc"), "--noEmit", "-p", "tsconfig.json"];
    const { code, output } = await run(cmd);
    const errors = [...output.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+): (.+)$/gm)].map((m) => `${m[1]}:${m[2]}: ${m[3]} ${m[4]}`);
    const result: Result = code === 0 ? { status: "passed", note: "" } : { status: "failed", failures: errors.length > 0 ? errors : [`tsc exited ${code}`] };
    return { result, log: `$ ${cmd.join(" ")}\n${output}` };
  });
}

function lint(): Promise<Step> {
  return step("lint", async () => {
    const findings = lintProject(ROOT).map((f) => `${f.path}:${f.line}: ${f.rule} -- ${f.message}`);
    return { result: findings.length === 0 ? { status: "passed", note: "" } : { status: "failed", failures: findings }, log: findings.join("\n") };
  });
}

/** Commits from `base` to HEAD that weaken a check without a `Check-change:` line (tools/check_integrity.py). */
function integrity(base: string | null): Promise<Step> {
  return step("integrity", async () => {
    if (base === null) return { result: { status: "not-run", why: "no base revision (pass --base or set CHECK_BASE)" }, log: "" };
    const cmd = ["python3", "-I", "-B", "tools/check_integrity.py", "--range", `${base}..HEAD`];
    const { code, output } = await run(cmd);
    const log = `$ ${cmd.join(" ")}\n${output}`;
    const all = lines(output);
    if (code === 0) return { result: { status: "passed", note: (all.at(-1) ?? "").replace(/^.*ok \(/, "").replace(/\)$/, "") }, log };
    const findings = code === 1 ? all.slice(0, -1) : [];
    return { result: { status: "failed", failures: findings.length > 0 ? findings : [`check_integrity.py exited ${code}: ${all.at(-1) ?? ""}`] }, log };
  });
}

function changedFiles(base: string | null): string[] {
  // Before the first commit there is no HEAD to compare with, and every file in the index is new.
  const tracked = git(["diff", "--name-only", "--relative", base ?? "HEAD", "--"]) ?? (base === null ? git(["ls-files", "--cached"]) : null) ?? "";
  const untracked = git(["ls-files", "--others", "--exclude-standard"]) ?? "";
  return [...new Set(lines(`${tracked}\n${untracked}`))].sort();
}

function tests(tier: Tier, base: string | null, inRepo: boolean): Promise<Step> {
  return step("tests", async () => {
    let files: string[] = [];
    let scope = "every test";
    if (tier === "fast") {
      if (!inRepo) return { result: { status: "not-run", why: "not a git checkout, so no change to select tests by" }, log: "" };
      const selection = selectTests(ROOT, changedFiles(base));
      if (selection.all) scope = `every test (${selection.reason})`;
      else if (selection.tests.length === 0) return { result: { status: "passed", note: "no test affected" }, log: "no changed file reaches a test" };
      else {
        files = selection.tests.map((t) => `./${t}`);
        scope = `${files.length} affected files`;
      }
    }
    const cmd = ["bun", "test", ...files];
    const { code, output } = await run(cmd);
    const log = `$ ${cmd.join(" ")}\n${output}`;
    const passed = /^\s*(\d+) pass$/m.exec(output)?.[1] ?? "0";
    if (code === 0) return { result: { status: "passed", note: `${passed} tests, ${scope}` }, log };
    const failed = lines(output).filter((l) => l.startsWith("(fail)")).map((l) => l.replace(/\s*\[[\d.]+m?s\]$/, ""));
    return { result: { status: "failed", failures: failed.length > 0 ? failed : [`bun test exited ${code} with no failed test named (see the log)`] }, log };
  });
}

function mutation(testsPassed: boolean, logDir: string): Promise<Step> {
  return step("mutation", async () => {
    if (!testsPassed) return { result: { status: "not-run", why: "the tests failed" }, log: "" };
    const { failures, note, log } = await checkMutation(ROOT, logDir);
    return { result: failures.length > 0 ? { status: "failed", failures } : { status: "passed", note }, log };
  });
}

function parseArgs(argv: string[]): { tier: Tier; base: string | null } | string {
  let tier: Tier = "full";
  let base: string | null = process.env.CHECK_BASE?.trim() || null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "fast" || arg === "full") tier = arg;
    else if (arg === "--base" && argv[i + 1] !== undefined) base = argv[++i]!;
    else return `unknown argument "${arg}"; usage: ./check [fast|full] [--base REV]`;
  }
  return { tier, base };
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (typeof args === "string") {
    console.error(`check: ${args}`);
    return 2;
  }
  const { tier } = args;
  const started = performance.now();
  const logDir = join(tmpdir(), "search-router-check", createHash("sha256").update(ROOT).digest("hex").slice(0, 10));
  const logPath = join(logDir, `${tier}.log`);
  const inRepo = git(["rev-parse", "--is-inside-work-tree"]) === "true";
  const base = !inRepo ? null : args.base !== null ? git(["rev-parse", "--verify", "--quiet", `${args.base}^{commit}`]) : git(["merge-base", "HEAD", "origin/main"]);
  if (inRepo && args.base !== null && base === null) {
    console.error(`check: base revision "${args.base}" does not exist`);
    return 2;
  }

  const steps: Step[] = [];
  const install = await step("install", async () => {
    const { code, output } = await run(["bun", "install", "--frozen-lockfile"]);
    return { result: code === 0 ? { status: "passed", note: "" } : { status: "failed", failures: [`bun install --frozen-lockfile exited ${code}`] }, log: output };
  });
  steps.push(install);
  if (install.result.status === "passed") {
    steps.push(...(await Promise.all([typecheck(), lint(), integrity(base)])));
    // Tests run alone: several of them measure real timers, and a busy machine would make them miss.
    const tested = await tests(tier, base, inRepo);
    steps.push(tested);
    if (tier === "full") steps.push(await mutation(tested.result.status === "passed", logDir));
  }

  mkdirSync(logDir, { recursive: true });
  const header = `check ${tier} at ${new Date().toISOString()} in ${ROOT}\nbase: ${base ?? "none"}\n`;
  writeFileSync(
    logPath,
    header + steps.map((s) => `\n== ${s.name}: ${s.result.status} in ${s.seconds.toFixed(1)}s\n${s.log}\n`).join(""),
  );

  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  const failures = steps.flatMap((s) => (s.result.status === "failed" ? s.result.failures.map((f) => `check ${tier}: ${s.name}: ${f}`) : []));
  const notRun = steps.flatMap((s) => (s.result.status === "not-run" ? [`${s.name} not run: ${s.result.why}`] : []));
  if (failures.length > 0) {
    for (const line of failures) console.log(line);
    // A CI runner keeps no file after the job: there the failed steps' output goes to the job log as well.
    if (process.env.CI !== undefined && process.env.CI !== "" && process.env.CI !== "false") {
      for (const s of steps.filter((x) => x.result.status === "failed")) console.log(`\n== ${s.name}\n${s.log}`);
    }
    console.log(`check ${tier}: FAILED in ${seconds}s, ${failures.length} failure(s)${notRun.length > 0 ? `; ${notRun.join("; ")}` : ""}; log ${logPath}`);
    return 1;
  }
  const done = steps
    .filter((s) => s.result.status === "passed" && s.name !== "install")
    .map((s) => (s.result.status === "passed" && s.result.note !== "" ? `${s.name} (${s.result.note})` : s.name));
  console.log(`check ${tier}: passed in ${seconds}s: ${done.join(", ")}${notRun.length > 0 ? `; ${notRun.join("; ")}` : ""}; log ${logPath}`);
  return 0;
}

process.exit(await main(process.argv.slice(2)));
