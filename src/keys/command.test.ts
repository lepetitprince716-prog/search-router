import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyCommand, type KeyCommandIo } from "./command.ts";
import { firstLine } from "./input.ts";
import { createKeyStore } from "./store.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");
let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "search-router-command-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Run {
  code: number;
  text: string;
  home: string;
  file: string;
}

async function run(args: string[], opts: { secret?: string; clipboard?: string; env?: Record<string, string>; home?: string; preset?: string } = {}): Promise<Run> {
  const home = opts.home ?? mkdtempSync(join(root, "home-"));
  const file = join(home, "keys.env");
  if (opts.preset !== undefined) writeFileSync(file, opts.preset);
  const env = (name: string) => opts.env?.[name];
  const lines: string[] = [];
  const io: KeyCommandIo = {
    store: createKeyStore({ env, home }),
    env,
    readSecret: async () => opts.secret ?? "",
    readClipboard: () => opts.clipboard ?? "",
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
  };
  const code = await keyCommand(args, io);
  return { code, text: lines.join("\n"), home, file };
}

describe("key list", () => {
  test("one line per known name with source and length, no value", async () => {
    const r = await run(["list"], { env: { EXA_API_KEY: "test-key-env" }, preset: "TAVILY_API_KEY=test-key-000\n" });
    expect(r.code).toBe(0);
    expect(r.text.split("\n")).toEqual([
      "TAVILY_API_KEY: file, 12 chars",
      "EXA_API_KEY: env, 12 chars",
      "PARALLEL_API_KEY: unset",
      "TINYFISH_API_KEY: unset",
      "DEEPSEEK_API_KEY: unset",
      "GEMINI_API_KEY: unset",
      "JEV_API_KEY: unset",
      "OPENROUTER_API_KEY: unset",
      "GITHUB_TOKEN: unset",
      "STACKEXCHANGE_KEY: unset",
      "CONTEXT7_API_KEY: unset",
      "OPENALEX_API_KEY: unset",
      "SEMANTIC_SCHOLAR_API_KEY: unset",
      "JINA_API_KEY: unset",
      "QIANFAN_API_KEY: unset",
      "BOCHA_API_KEY: unset",
    ]);
    expect(r.text).not.toContain("test-key-000");
    expect(r.text).not.toContain("test-key-env");
  });
});

describe("key set", () => {
  test("stores a typed value in a 0600 file and reports name and length only", async () => {
    const r = await run(["set", "TAVILY_API_KEY"], { secret: "  test-key-000 \n" });
    expect(r.code).toBe(0);
    expect(readFileSync(r.file, "utf8")).toBe("TAVILY_API_KEY=test-key-000\n");
    expect(statSync(r.file).mode & 0o777).toBe(0o600);
    expect(r.text).toBe("TAVILY_API_KEY: saved to the key file, 12 chars");
  });

  test("--clipboard takes the value from the clipboard", async () => {
    const r = await run(["set", "EXA_API_KEY", "--clipboard"], { clipboard: "test-key-111\n", secret: "test-key-wrong" });
    expect(readFileSync(r.file, "utf8")).toBe("EXA_API_KEY=test-key-111\n");
  });

  test("changing one name keeps the others", async () => {
    const r = await run(["set", "TAVILY_API_KEY"], { secret: "test-key-999", preset: "# note\nEXA_API_KEY=test-key-111\nTAVILY_API_KEY=test-key-000\n" });
    expect(readFileSync(r.file, "utf8")).toBe("# note\nEXA_API_KEY=test-key-111\nTAVILY_API_KEY=test-key-999\n");
  });

  test.each([
    ["empty", ""],
    ["blank", "   \n"],
    ["inner space", "test key 000"],
    ["inner newline", "test-key-000\ntest-key-111"],
    ["tab", "test-key\t000"],
  ])("a %s value is refused, the file is untouched and the value is not echoed", async (_label, secret) => {
    const r = await run(["set", "TAVILY_API_KEY"], { secret, preset: "EXA_API_KEY=test-key-111\n" });
    expect(r.code).toBe(2);
    expect(readFileSync(r.file, "utf8")).toBe("EXA_API_KEY=test-key-111\n");
    expect(r.text).not.toContain("test-key-000");
    expect(r.text).not.toContain("test key");
  });

  test("an unknown name, a missing name and an extra argument are refused without echoing the argument", async () => {
    for (const args of [["set", "test-key-000"], ["set"], ["set", "TAVILY_API_KEY", "test-key-000"], ["set", "TAVILY_API_KEY", "--bogus-test-key-000"]]) {
      const r = await run(args, { secret: "test-key-111" });
      expect(r.code).toBe(2);
      expect(r.text).not.toContain("test-key-000");
      expect(existsSync(r.file)).toBe(false);
    }
  });

  test("a key file directory inside a git working tree is refused and nothing is written", async () => {
    const repo = mkdtempSync(join(root, "repo-"));
    mkdirSync(join(repo, ".git"));
    const home = join(repo, "state");
    const r = await run(["set", "TAVILY_API_KEY"], { secret: "test-key-000", home });
    expect(r.code).toBe(1);
    expect(r.text).toContain("git working tree");
    expect(r.text).not.toContain("test-key-000");
    expect(existsSync(home)).toBe(false);
  });
});

describe("key add", () => {
  test("a pasted key with a documented prefix is saved under its provider's name, value never shown", async () => {
    const value = `sk-or-v1-${"0".repeat(64)}`;
    const r = await run(["add"], { secret: `${value}\n` });
    expect(r.code).toBe(0);
    expect(readFileSync(r.file, "utf8")).toBe(`OPENROUTER_API_KEY=${value}\n`);
    expect(r.text).toBe(`OPENROUTER_API_KEY: saved to the key file, ${value.length} chars`);
  });

  test("--clipboard reads the clipboard instead of the prompt", async () => {
    const r = await run(["add", "--clipboard"], { clipboard: "tvly-test-0000", secret: "jina_test0000" });
    expect(r.code).toBe(0);
    expect(readFileSync(r.file, "utf8")).toBe("TAVILY_API_KEY=tvly-test-0000\n");
  });

  test("an unrecognised key is refused without writing or echoing it, and a name argument is refused", async () => {
    const unknown = await run(["add"], { secret: "sk-test-unknown-0000" });
    expect(unknown.code).toBe(2);
    expect(existsSync(unknown.file)).toBe(false);
    expect(unknown.text).toContain("key set <NAME>");
    expect(unknown.text).not.toContain("sk-test-unknown-0000");

    const named = await run(["add", "TAVILY_API_KEY"], { secret: "tvly-test-0000" });
    expect(named.code).toBe(2);
    expect(existsSync(named.file)).toBe(false);
  });
});

describe("key import-env", () => {
  test("writes the known names that are set, lists names only", async () => {
    const r = await run(["import-env"], { env: { TAVILY_API_KEY: "test-key-000", DEEPSEEK_API_KEY: "test-key-222" } });
    expect(r.code).toBe(0);
    expect(readFileSync(r.file, "utf8")).toBe("TAVILY_API_KEY=test-key-000\nDEEPSEEK_API_KEY=test-key-222\n");
    expect(r.text).toStartWith("imported: TAVILY_API_KEY, DEEPSEEK_API_KEY");
    expect(r.text).not.toContain("test-key-");
  });

  test("named arguments import only those names; an invalid or unset one is skipped by name", async () => {
    const r = await run(["import-env", "TAVILY_API_KEY", "EXA_API_KEY", "PARALLEL_API_KEY"], { env: { TAVILY_API_KEY: "test-key-000", EXA_API_KEY: "test key bad", DEEPSEEK_API_KEY: "test-key-222" } });
    expect(readFileSync(r.file, "utf8")).toBe("TAVILY_API_KEY=test-key-000\n");
    expect(r.text).toContain("EXA_API_KEY");
    expect(r.text).toContain("PARALLEL_API_KEY");
    expect(r.text).not.toContain("test-key-");
    expect(r.text).not.toContain("test key bad");
  });

  test("a key set under its alias is imported under its own name", async () => {
    const r = await run(["import-env", "JEV_API_KEY"], { env: { TYPESAFE_API_KEY: "test-key-jev" } });
    expect(r.code).toBe(0);
    expect(readFileSync(r.file, "utf8")).toBe("JEV_API_KEY=test-key-jev\n");
    expect(r.text).not.toContain("test-key-jev");
  });

  test("nothing to import writes no file; an unknown name is refused before anything is written", async () => {
    const none = await run(["import-env"], {});
    expect(none.code).toBe(0);
    expect(none.text).toContain("imported: none");
    expect(existsSync(none.file)).toBe(false);
    const bad = await run(["import-env", "TAVILY_API_KEY", "HOME"], { env: { TAVILY_API_KEY: "test-key-000" } });
    expect(bad.code).toBe(2);
    expect(existsSync(bad.file)).toBe(false);
  });
});

describe("key unset", () => {
  test("removes the name and keeps the others", async () => {
    const r = await run(["unset", "TAVILY_API_KEY"], { preset: "TAVILY_API_KEY=test-key-000\n# note\nEXA_API_KEY=test-key-111\n" });
    expect(r.code).toBe(0);
    expect(readFileSync(r.file, "utf8")).toBe("# note\nEXA_API_KEY=test-key-111\n");
    expect(r.text).not.toContain("test-key-");
  });

  test("says when the environment still provides the name", async () => {
    const r = await run(["unset", "TAVILY_API_KEY"], { preset: "TAVILY_API_KEY=test-key-000\n", env: { TAVILY_API_KEY: "test-key-env" } });
    expect(r.text).toContain("still set in the environment");
    expect(r.text).not.toContain("test-key-");
  });

  test("unsetting from a missing file creates nothing", async () => {
    const r = await run(["unset", "TAVILY_API_KEY"]);
    expect(r.code).toBe(0);
    expect(existsSync(r.file)).toBe(false);
  });
});

test("an unknown subcommand prints usage", async () => {
  expect((await run(["frobnicate"])).code).toBe(2);
  expect((await run([])).code).toBe(2);
});

test("firstLine takes the first line of piped text", () => {
  expect(firstLine("test-key-000\r\nsecond\n")).toBe("test-key-000");
  expect(firstLine("")).toBe("");
});

describe("the real CLI process", () => {
  async function cli(home: string, args: string[], stdin: string): Promise<{ code: number; text: string }> {
    const proc = Bun.spawn(["bun", "run", CLI, ...args], {
      stdin: new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", SEARCH_ROUTER_HOME: home },
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, text: out + err };
  }

  test("set from a pipe, then list and doctor show the source, never the value", async () => {
    const home = mkdtempSync(join(root, "home-"));
    const set = await cli(home, ["key", "set", "TAVILY_API_KEY"], "test-key-000\n");
    expect(set.code).toBe(0);
    const list = await cli(home, ["key", "list"], "");
    expect(list.text).toContain("TAVILY_API_KEY: file, 12 chars");
    const doctor = await cli(home, ["doctor"], "");
    expect(doctor.text).toMatch(/tavily: enabled; key TAVILY_API_KEY from file, 12 chars/);
    expect(doctor.text).toMatch(/exa: disabled; key EXA_API_KEY unset/);
    for (const out of [set, list, doctor]) expect(out.text).not.toContain("test-key-000");
    expect(statSync(join(home, "keys.env")).mode & 0o777).toBe(0o600);
    const unset = await cli(home, ["key", "unset", "TAVILY_API_KEY"], "");
    expect(unset.code).toBe(0);
    expect((await cli(home, ["key", "list"], "")).text).toContain("TAVILY_API_KEY: unset");
  });
});
