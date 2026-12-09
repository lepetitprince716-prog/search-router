// Lint rules chosen by the defects they stop, on top of the compiler's own strict options (tsconfig.json).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lineOf, scan } from "./source.ts";

export interface Finding {
  path: string;
  line: number;
  rule: string;
  message: string;
}

interface Rule {
  id: string;
  message: string;
  pattern: RegExp;
  /** Files the rule looks at, by project-relative path. */
  applies(path: string): boolean;
}

/** Standard output carries the CLI's answer and the MCP protocol; only these files may write to it. */
const STDOUT_WRITERS = new Set(["src/cli.ts", "src/server/main.ts", "eval/run.ts"]);
const isTest = (path: string): boolean => path.endsWith(".test.ts");
const isTooling = (path: string): boolean => path.startsWith("tools/") || path.endsWith(".fixture.ts");

export const RULES: readonly Rule[] = [
  {
    id: "focused-or-skipped-test",
    message: "a focused, skipped, todo or failing-marked test hides the rest of the suite or itself from the run",
    pattern: /\b(?:test|it|describe)\s*\.\s*(?:only|skip|todo|failing)\b/g,
    applies: isTest,
  },
  {
    id: "stdout",
    message: "standard output carries the CLI's answer and the MCP protocol; write diagnostics to stderr",
    pattern: /\bconsole\s*\.\s*(?:log|info|debug|table|dir)\s*\(|\bprocess\s*\.\s*stdout\b|\bBun\s*\.\s*stdout\b/g,
    applies: (path) => !STDOUT_WRITERS.has(path) && !isTest(path) && !isTooling(path),
  },
  {
    id: "debugger",
    message: "a debugger statement left in the code",
    pattern: /\bdebugger\b/g,
    applies: () => true,
  },
];

export function lintSource(path: string, src: string): Finding[] {
  const { masked } = scan(src);
  const findings: Finding[] = [];
  for (const rule of RULES) {
    if (!rule.applies(path)) continue;
    for (const match of masked.matchAll(rule.pattern)) {
      findings.push({ path, line: lineOf(src, match.index), rule: rule.id, message: rule.message });
    }
  }
  return findings;
}

/** Every TypeScript file of the project outside `node_modules`, as project-relative paths. */
export function sourceFiles(root: string): string[] {
  return [...new Bun.Glob("**/*.ts").scanSync({ cwd: root })].filter((p) => !p.split("/").includes("node_modules")).sort();
}

export function lintProject(root: string): Finding[] {
  return sourceFiles(root).flatMap((path) => lintSource(path, readFileSync(join(root, path), "utf8")));
}
