import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStamp } from "./build.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function tree(): string {
  const root = mkdtempSync(join(tmpdir(), "search-router-build-"));
  roots.push(root);
  mkdirSync(join(root, "src", "deep"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "");
  writeFileSync(join(root, "src", "deep", "b.ts"), "");
  writeFileSync(join(root, "package.json"), "{}");
  return root;
}

const touch = (path: string, seconds: number): void => utimesSync(path, seconds, seconds);

describe("buildStamp", () => {
  test("is the newest modification time among sources and package.json, in milliseconds, then the Bun version", () => {
    const root = tree();
    touch(join(root, "src", "a.ts"), 1_000);
    touch(join(root, "src", "deep", "b.ts"), 2_000);
    touch(join(root, "package.json"), 1_500);
    expect(buildStamp(root)).toBe(`2000000-${Bun.version}`);
  });

  test("includes the Bun version, so a process started by an older runtime is replaced", () => {
    const root = tree();
    expect(buildStamp(root).endsWith(`-${Bun.version}`)).toBe(true);
    expect(Bun.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("a change in a nested source or in package.json changes it", () => {
    const root = tree();
    touch(join(root, "src", "a.ts"), 1_000);
    touch(join(root, "src", "deep", "b.ts"), 1_000);
    touch(join(root, "package.json"), 1_000);
    const before = buildStamp(root);
    touch(join(root, "src", "deep", "b.ts"), 3_000);
    const afterSource = buildStamp(root);
    expect(afterSource).not.toBe(before);
    touch(join(root, "package.json"), 4_000);
    expect(buildStamp(root)).not.toBe(afterSource);
  });

  test("test files and other file types do not count", () => {
    const root = tree();
    for (const f of ["src/a.ts", "src/deep/b.ts", "package.json"]) touch(join(root, f), 1_000);
    const before = buildStamp(root);
    writeFileSync(join(root, "src", "a.test.ts"), "");
    touch(join(root, "src", "a.test.ts"), 9_000);
    writeFileSync(join(root, "src", "notes.md"), "");
    touch(join(root, "src", "notes.md"), 9_000);
    expect(buildStamp(root)).toBe(before);
  });

  test("a folder without sources gives a stamp instead of an error", () => {
    expect(buildStamp(join(tmpdir(), "search-router-no-such-root"))).toBe(`0-${Bun.version}`);
  });
});
