import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editKeyFile, gitTreeAround, parseKeyFile, writeKeyFile } from "./keyfile.ts";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "search-router-keyfile-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function freshHome(): string {
  return mkdtempSync(join(root, "home-"));
}

describe("parseKeyFile", () => {
  test("skips comments and blank lines, trims values, last line of a name wins", () => {
    const text = ["# a comment", "", "TAVILY_API_KEY=test-key-000", "  # indented comment", "EXA_API_KEY = x", "EXA_API_KEY=test-key-111  ", "garbage line", "TAVILY_API_KEY=test-key-222\r", ""].join("\n");
    expect(parseKeyFile(text)).toEqual(
      new Map([
        ["TAVILY_API_KEY", "test-key-222"],
        ["EXA_API_KEY", "test-key-111"],
      ]),
    );
  });

  test("a last line with an empty value removes the name; quotes are not special", () => {
    expect(parseKeyFile("A=1\nA=\n").has("A")).toBe(false);
    expect(parseKeyFile('A="v"\n').get("A")).toBe('"v"');
  });
});

describe("editKeyFile", () => {
  test("changing one name keeps every other line, comments included", () => {
    const before = "# keep me\nEXA_API_KEY=test-key-111\n\nTAVILY_API_KEY=test-key-000\n";
    expect(editKeyFile(before, new Map([["TAVILY_API_KEY", "test-key-999"]]))).toBe("# keep me\nEXA_API_KEY=test-key-111\n\nTAVILY_API_KEY=test-key-999\n");
  });

  test("a duplicated name is rewritten once, at its last line", () => {
    expect(editKeyFile("A=1\nB=2\nA=3\n", new Map([["A", "9"]]))).toBe("B=2\nA=9\n");
  });

  test("a new name is appended, a removed name disappears, an empty result is empty", () => {
    expect(editKeyFile("A=1\n", new Map([["B", "2"]]))).toBe("A=1\nB=2\n");
    expect(editKeyFile("A=1\nB=2\nA=3\n", new Map([["A", null]]))).toBe("B=2\n");
    expect(editKeyFile("A=1\n", new Map([["A", null]]))).toBe("");
    expect(editKeyFile("", new Map([["A", "1"]]))).toBe("A=1\n");
  });
});

describe("writeKeyFile", () => {
  test("creates the directory 0700 and the file 0600, leaves no temporary file", () => {
    const home = join(freshHome(), "nested");
    const path = join(home, "keys.env");
    expect(writeKeyFile(path, new Map([["TAVILY_API_KEY", "test-key-000"]]))).toEqual({ ok: true });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(readFileSync(path, "utf8")).toBe("TAVILY_API_KEY=test-key-000\n");
    expect(readdirSync(home)).toEqual(["keys.env"]);
  });

  test("an existing wide directory and file are tightened, other lines survive", () => {
    const home = freshHome();
    const path = join(home, "keys.env");
    writeFileSync(path, "# note\nEXA_API_KEY=test-key-111\n", { mode: 0o644 });
    expect(writeKeyFile(path, new Map([["TAVILY_API_KEY", "test-key-000"]]))).toEqual({ ok: true });
    expect(readFileSync(path, "utf8")).toBe("# note\nEXA_API_KEY=test-key-111\nTAVILY_API_KEY=test-key-000\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });

  test("refuses inside a git working tree, also when the directory does not exist yet, and writes nothing", () => {
    const repo = freshHome();
    mkdirSync(join(repo, ".git"));
    const home = join(repo, "deep", "er");
    const result = writeKeyFile(join(home, "keys.env"), new Map([["TAVILY_API_KEY", "test-key-000"]]));
    expect(result.ok).toBe(false);
    expect(existsSync(home)).toBe(false);
    expect(gitTreeAround(home)).not.toBeNull();
    if (!result.ok) expect(result.error).not.toContain("test-key-000");
  });

  test("a .git file (worktree or submodule) counts too", () => {
    const repo = freshHome();
    writeFileSync(join(repo, ".git"), "gitdir: elsewhere\n");
    expect(writeKeyFile(join(repo, "keys.env"), new Map([["A", "1"]])).ok).toBe(false);
  });

  test("a directory outside any working tree is fine", () => {
    expect(gitTreeAround(freshHome())).toBeNull();
  });
});
