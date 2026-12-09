import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dependencyGraph, selectTests } from "./affected.ts";
import { lintSource } from "./lint.ts";
import { scan } from "./source.ts";

describe("scan", () => {
  const masked = (src: string) => scan(src).masked;

  test("blanks comments, strings, template text and regular expressions, keeping code and line breaks", () => {
    const src = 'a = "x>y"; // c<d\nb = /e<f/g; /* g<h */ c = `t<u ${v < w} z>q`;';
    const out = masked(src);
    expect(out.length).toBe(src.length);
    expect(out.split("\n").length).toBe(2);
    expect([...out.matchAll(/</g)].length).toBe(1);
    expect(out).toContain("v < w");
    expect(out).not.toContain("x>y");
  });

  test("a slash after a value is a division, after an operator or a keyword it starts a regular expression", () => {
    expect(masked("x = a / b / c;")).toBe("x = a / b / c;");
    expect(masked("return /a+b/.test(s);")).toBe("return /   /.test(s);");
    expect(masked("f(/x/, 1)")).toBe("f(/ /, 1)");
  });

  test("nested template expressions come back to template text at the right brace", () => {
    const out = masked("`a ${ {k: 1}.k + `b ${c}` } d<e`");
    expect(out).toContain("{k: 1}.k");
    expect(out).toContain("c");
    expect(out).not.toContain("d<e");
  });

  test("string spans are reported without their quotes", () => {
    const src = `q("SELECT 1 WHERE a >= ?")`;
    const [span] = scan(src).strings;
    expect(src.slice(span!.start, span!.end)).toBe("SELECT 1 WHERE a >= ?");
  });
});

describe("lint", () => {
  test("a focused or skipped test is a finding, in test files only", () => {
    for (const marker of ["only", "skip", "todo", "failing"]) {
      expect(lintSource("src/a.test.ts", `test.${marker}("x", () => {});`).map((f) => f.rule)).toEqual(["focused-or-skipped-test"]);
      expect(lintSource("src/a.ts", `test.${marker}("x", () => {});`)).toEqual([]);
    }
    expect(lintSource("src/a.test.ts", 'test("only when skip", () => {}); // test.only(')).toEqual([]);
  });

  test("standard output is written only by the CLI, the MCP entry and the live eval", () => {
    expect(lintSource("src/route/plan.ts", 'console.log("x");').map((f) => f.line)).toEqual([1]);
    expect(lintSource("src/route/plan.ts", "\nprocess.stdout.write(s);").map((f) => f.line)).toEqual([2]);
    expect(lintSource("src/route/plan.ts", 'console.error("x"); const t = "console.log(";')).toEqual([]);
    for (const allowed of ["src/cli.ts", "src/server/main.ts", "eval/run.ts", "src/x.test.ts", "src/runtime/guard.fixture.ts", "tools/check/main.ts"]) {
      expect(lintSource(allowed, 'console.log("x");')).toEqual([]);
    }
  });

  test("a debugger statement is a finding anywhere", () => {
    expect(lintSource("src/cli.ts", "if (x) debugger;").map((f) => f.rule)).toEqual(["debugger"]);
  });
});

describe("affected tests", () => {
  function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "check-affected-"));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  }

  const root = project({
    "src/cli.ts": '#!/usr/bin/env bun\nimport { a } from "./route/a.ts";\nvoid a;\n',
    "src/route/a.ts": 'import { b } from "./b.ts";\nexport const a = b;\n',
    "src/route/b.ts": "export const b = 1;\n",
    "src/route/c.ts": "export const c = 2;\n",
    "src/route/a.test.ts": 'import { a } from "./a.ts";\nvoid a;\n',
    "src/route/c.test.ts": 'import { c } from "./c.ts";\nvoid c;\n',
    "src/daemon/process.test.ts": 'const CLI = join(import.meta.dir, "..", "cli.ts");\n',
    "src/launcher.test.ts": 'const L = join(import.meta.dir, "..", "bin", "search-router");\n',
    "eval/policy.test.ts": "export {};\n",
  });

  test("imports (behind a shebang too) and the files a test starts as a process are edges; starting the launcher also runs the CLI entry", () => {
    const graph = dependencyGraph(root);
    expect(graph.get("src/cli.ts")).toEqual(["src/route/a.ts"]);
    expect(graph.get("src/route/a.ts")).toEqual(["src/route/b.ts"]);
    expect(graph.get("src/daemon/process.test.ts")).toEqual(["src/cli.ts"]);
    expect(graph.get("src/launcher.test.ts")).toEqual(["bin/search-router", "src/cli.ts"]);
  });

  test("a change reaches every test that depends on it, directly or through other files", () => {
    const selection = selectTests(root, ["src/route/b.ts"]);
    expect(selection).toEqual({ all: false, tests: ["src/daemon/process.test.ts", "src/launcher.test.ts", "src/route/a.test.ts"] });
  });

  test("a change to the launcher selects the tests that start it", () => {
    expect(selectTests(root, ["bin/search-router"])).toEqual({ all: false, tests: ["src/launcher.test.ts"] });
  });

  test("a change no test depends on selects none; a changed test selects itself", () => {
    expect(selectTests(root, ["README.md"])).toEqual({ all: false, tests: [] });
    expect(selectTests(root, ["src/route/c.test.ts"])).toEqual({ all: false, tests: ["src/route/c.test.ts"] });
  });

  test("a data file selects every test of its feature", () => {
    expect(selectTests(root, ["src/route/fixtures/x/y.json"])).toEqual({ all: false, tests: ["src/route/a.test.ts", "src/route/c.test.ts"] });
    expect(selectTests(root, ["eval/queries.jsonl"])).toEqual({ all: false, tests: ["eval/policy.test.ts"] });
  });

  test("the dependencies, the runner's configuration and the test preload select everything", () => {
    for (const path of ["package.json", "bun.lock", "bunfig.toml", "tsconfig.json", "src/testing/preload.ts"]) {
      expect(selectTests(root, [path]).all).toBe(true);
    }
  });
});
