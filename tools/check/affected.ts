// Which test files a change can affect: the fast tier runs those and no others.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { sourceFiles } from "./lint.ts";

/** A change to one of these can change any test's outcome: the runner's configuration, the dependencies, the test preload. */
const EVERYTHING = [/^package\.json$/, /^bun\.lock$/, /^bunfig\.toml$/, /^tsconfig[^/]*\.json$/, /^src\/testing\//];

/** `join(import.meta.dir, "..", "cli.ts")`: how a test names a file it starts as a process. */
const JOINED_PATH = /join\(\s*import\.meta\.dir((?:\s*,\s*"[^"`$]*")+)\s*\)/g;

/** The launcher runs the CLI's entry file (SPEC "Running the CLI"): a test that starts it depends on both. */
const LAUNCHER = "bin/search-router";
const CLI_ENTRY = "src/cli.ts";

export type Selection = { all: true; reason: string } | { all: false; tests: string[] };

/** Project-relative files each file depends on at run time: its relative imports and the files it starts as processes. */
export function dependencyGraph(root: string): Map<string, string[]> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const graph = new Map<string, string[]>();
  for (const file of sourceFiles(root)) {
    const src = readFileSync(join(root, file), "utf8");
    const here = dirname(file);
    const deps = new Set<string>();
    // Bun's transpiler refuses the shebang line an entry point starts with.
    for (const { path } of transpiler.scanImports(src.replace(/^#!.*/, ""))) {
      if (path.startsWith(".")) deps.add(normalize(join(here, path)));
    }
    for (const match of src.matchAll(JOINED_PATH)) {
      const segments = [...match[1]!.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
      const target = relative(root, join(root, here, ...segments));
      if (target === LAUNCHER) deps.add(LAUNCHER).add(CLI_ENTRY);
      else if (target.endsWith(".ts") && existsSync(join(root, target))) deps.add(target);
    }
    graph.set(file, [...deps]);
  }
  return graph;
}

export function selectTests(root: string, changed: readonly string[]): Selection {
  const global = changed.find((path) => EVERYTHING.some((pattern) => pattern.test(path)));
  if (global !== undefined) return { all: true, reason: `${global} changed` };
  const graph = dependencyGraph(root);
  const tests = [...graph.keys()].filter((file) => file.endsWith(".test.ts"));
  // A file that is not TypeScript (a fixture, a query set) is read at run time: every test of its feature may read it.
  const featureOf = (path: string): string => path.split("/").slice(0, path.startsWith("src/") ? 2 : 1).join("/") + "/";
  const dataFeatures = new Set(changed.filter((path) => !path.endsWith(".ts")).map(featureOf));
  // Walk the graph backwards from the changed files: everything reached depends on one of them.
  const dependents = new Map<string, string[]>();
  for (const [file, deps] of graph) for (const dep of deps) dependents.set(dep, [...(dependents.get(dep) ?? []), file]);
  const reached = new Set<string>(changed);
  const queue = [...changed];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    for (const dependent of dependents.get(file) ?? []) {
      if (!reached.has(dependent)) {
        reached.add(dependent);
        queue.push(dependent);
      }
    }
  }
  return {
    all: false,
    tests: tests.filter((test) => reached.has(test) || dataFeatures.has(featureOf(test))).sort(),
  };
}
