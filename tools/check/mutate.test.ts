import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dependencyGraph } from "./affected.ts";
import { applyMutant, cacheKey, candidates, integerMutant, judge, mutantsOf, parseConfig, regionRanges, type Target, type Verdict } from "./mutate.ts";
import { scan } from "./source.ts";

const whole = (file = "m.ts"): Target => ({ file, tests: ["m.test.ts"] });
const changes = (src: string, target = whole()) => candidates(src, target).map((m) => `${m.line}:${m.from}>${m.to}`);

describe("mutants", () => {
  test("comparisons, equality, logic, arithmetic, booleans, integers and Math calls are each changed once per site", () => {
    const src = "export const f = (a: number, b: number) => a >= b && a !== b ? Math.max(a + 2, b * 1) : true;\n";
    expect(changes(src)).toEqual(["1:>=>>", "1:&&>||", "1:!==>===", "1:Math.max>Math.min", "1:+>-", "1:2>3", "1:*>/", "1:1>0", "1:true>false"]);
  });

  test("comments, strings, arrows, type arguments and shifts are left alone", () => {
    const src = '// a < b && c\nconst s = "x >= 1 || 2";\nconst p: Promise<Map<string, number>> = Promise.resolve(new Map());\nconst g = (x: number) => x >> 1;\n';
    expect(changes(src)).toEqual(["4:1>0"]);
  });

  test("an integer becomes the next one, 1 becomes 0 and 0 becomes 1; decimals and separators are read whole", () => {
    expect([integerMutant(0), integerMutant(1), integerMutant(20), integerMutant(86_400_000)]).toEqual(["1", "0", "21", "86400001"]);
    expect(changes("const a = 0.2;\nconst b = 86_400_000;\nconst c = 0x1f;\n")).toEqual(["2:86_400_000>86400001"]);
  });

  test("a line that only writes to stderr is not mutated", () => {
    expect(changes('console.error(`x: ${String(e).slice(0, 160)}`);\nconst n = 3;\n')).toEqual(["2:3>4"]);
  });

  test("SQL comparisons change inside SQL strings of a target that asks for them, and nowhere else", () => {
    const src = 'const q = "SELECT MAX(ts) FROM calls WHERE ts >= ? AND outcome != \'x\' ORDER BY ts DESC";\nconst label = "a >= b";\n';
    expect(changes(src)).toEqual([]);
    expect(changes(src, { ...whole(), sql: true })).toEqual(["1:MAX>MIN", "1:>=>>", "1:AND>OR", "1:!=>=", "1:DESC>ASC"]);
  });

  test("a change that only touches a type is not a mutant", () => {
    const src = "let a: 1 | 2 = 1;\nexport const b = a;\n";
    expect(changes(src)).toEqual(["1:1>0", "1:2>3", "1:1>0"]);
    expect(mutantsOf(src, whole()).map((m) => m.start)).toEqual([src.lastIndexOf("1;")]);
  });

  test("applying a mutant replaces exactly its text", () => {
    const src = "const x = a < b;\n";
    const [m] = candidates(src, whole());
    expect(applyMutant(src, m!)).toBe("const x = a <= b;\n");
  });
});

describe("regions", () => {
  const src = [
    "export function f(x: number): number {", // 1
    "  if (x > 1) return 2;", // 2
    "  return 3;", // 3
    "}", // 4
    "const g = (y: number): boolean => {", // 5
    "  return y > 4;", // 6
    "};", // 7
    "const h = (z: number) => z > 5;", // 8
    "run(() => {", // 9
    "  const first = 6;", // 10
    "  if (first > 7) return;", // 11
    "});", // 12
    "const outside = 8;", // 13
  ].join("\n");
  const lines = (regions: Target["regions"]) => candidates(src, { ...whole(), regions }).map((m) => m.line);

  test("a function, a const and the rest of a block are mutated, nothing else", () => {
    expect(lines(["f"])).toEqual([2, 2, 2, 3]);
    expect(lines(["g", "h"])).toEqual([6, 6, 8, 8]);
    expect(lines([{ blockOf: "first" }])).toEqual([10, 11, 11]);
  });

  test("a name declared twice or not at all is an error", () => {
    expect(() => regionRanges(scan(src).masked, ["nothing"], "m.ts")).toThrow('region "nothing" is declared 0 times');
  });
});

describe("config and verdicts", () => {
  const config = (allowed: unknown[]) => JSON.stringify({ targets: [{ file: "m.ts", tests: ["m.test.ts"] }], allowed });

  test("an allowed entry needs a reason of 20 characters or more, and a target it belongs to", () => {
    const entry = { file: "m.ts", line: "x", from: "<", to: "<=", nth: 1, reason: "too short" };
    expect(() => parseConfig(config([entry]))).toThrow("needs a reason of 20 characters");
    expect(() => parseConfig(config([{ ...entry, file: "n.ts", reason: "a reason long enough to count" }]))).toThrow("which is not a target");
    expect(() => parseConfig(config([{ ...entry, nth: 0, reason: "a reason long enough to count" }]))).toThrow("needs line, from, to and nth");
    expect(parseConfig(config([{ ...entry, reason: "a reason long enough to count" }])).allowed).toHaveLength(1);
  });

  test("a survivor is a failure unless allowed at its site, and an allowed entry no survivor matches is one too", () => {
    const v = (text: string, killed: boolean, nth = 1): Verdict => ({ file: "m.ts", line: 3, text, from: "<", to: "<=", nth, killed });
    const allowed = [
      { file: "m.ts", line: "a < b", from: "<", to: "<=", nth: 1, reason: "a and b are never equal here" },
      { file: "m.ts", line: "c < d", from: "<", to: "<=", nth: 1, reason: "this one no longer survives" },
      { file: "m.ts", line: "g < h || i < j", from: "<", to: "<=", nth: 2, reason: "i and j are never equal here" },
    ];
    const judged = judge([v("a < b", false), v("c < d", true), v("e < f", false), v("g < h || i < j", false, 1), v("g < h || i < j", false, 2)], allowed);
    expect(judged.allowedCount).toBe(2);
    expect(judged.failures).toEqual([
      "m.ts:3: '<' -> '<=' survived: e < f",
      "m.ts:3: '<' -> '<=' survived: g < h || i < j",
      "allowed entry no longer matches a surviving mutant: m.ts: '<' -> '<=' in \"c < d\"",
    ]);
  });

  test("an allowed entry that matches survivors on two lines that read the same is a failure", () => {
    const v = (line: number): Verdict => ({ file: "m.ts", line, text: "return 0;", from: "0", to: "1", nth: 1, killed: false });
    const allowed = [{ file: "m.ts", line: "return 0;", from: "0", to: "1", nth: 1, reason: "the value is never read by anyone" }];
    expect(judge([v(3)], allowed).failures).toEqual([]);
    expect(judge([v(3), v(9)], allowed).failures).toEqual(['allowed entry matches 2 surviving mutants on lines that read the same: m.ts: \'0\' -> \'1\' in "return 0;"']);
  });

  test("sites of the same change on one line are counted in order", () => {
    expect(candidates("const x = a || b || c;\n", whole()).map((m) => `${m.from}>${m.to}#${m.nth}`)).toEqual(["||>&&#1", "||>&&#2"]);
  });

  test("the cache key follows the module, its tests and what they import, and nothing else", () => {
    const root = mkdtempSync(join(tmpdir(), "check-mutate-"));
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write("src/m.ts", 'import { h } from "./helper.ts";\nexport const m = h;\n');
    write("src/helper.ts", "export const h = 1;\n");
    write("src/m.test.ts", 'import { m } from "./m.ts";\nimport { f } from "./fake.ts";\nvoid m; void f;\n');
    write("src/fake.ts", "export const f = 2;\n");
    write("src/other.ts", "export const o = 3;\n");
    const target: Target = { file: "src/m.ts", tests: ["src/m.test.ts"] };
    const key = () => cacheKey(root, target, dependencyGraph(root));
    const first = key();
    write("src/other.ts", "export const o = 4;\n");
    expect(key()).toBe(first);
    for (const [path, text] of [["src/helper.ts", "export const h = 5;\n"], ["src/fake.ts", "export const f = 6;\n"], ["src/m.test.ts", 'import { m } from "./m.ts";\nvoid m;\n']] as const) {
      const before = key();
      write(path, text);
      expect({ path, changed: key() !== before }).toEqual({ path, changed: true });
    }
  });

  test("the cache key follows every module of the tool, not only its entry", async () => {
    // A copy of the tool, so that its modules can change without touching the real ones.
    const tool = mkdtempSync(join(tmpdir(), "check-tool-"));
    cpSync(import.meta.dir, tool, { recursive: true });
    const { cacheKey: keyOf } = (await import(join(tool, "mutate.ts"))) as typeof import("./mutate.ts");
    const root = mkdtempSync(join(tmpdir(), "check-mutate-"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/m.ts"), "export const m = 1;\n");
    writeFileSync(join(root, "src/m.test.ts"), 'import { m } from "./m.ts";\nvoid m;\n');
    const target: Target = { file: "src/m.ts", tests: ["src/m.test.ts"] };
    const key = () => keyOf(root, target, dependencyGraph(root));
    for (const module of ["mutate.ts", "source.ts", "affected.ts", "lint.ts"]) {
      const before = key();
      writeFileSync(join(tool, module), readFileSync(join(tool, module), "utf8") + "\n// changed\n");
      expect({ module, changed: key() !== before }).toEqual({ module, changed: true });
    }
  });
});
