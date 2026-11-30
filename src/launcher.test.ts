// bin/search-router in a copy of the repository layout with a stub `src/cli.ts`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LAUNCHER = join(import.meta.dir, "..", "bin", "search-router");

let root: string; // the copy of the layout
let scratch: string;
beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "search-router-launcher-")));
  root = join(scratch, "repo");
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "src"));
  copyFileSync(LAUNCHER, join(root, "bin", "search-router"));
  chmodSync(join(root, "bin", "search-router"), 0o755);
  writeFileSync(join(root, "src", "cli.ts"), `console.log("stub " + process.argv.slice(2).join(","));\n`);
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

async function launch(args: string[], opts: { launcher?: string; path?: string; home?: string; cwd?: string; cdpath?: string } = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn([opts.launcher ?? join(root, "bin", "search-router"), ...args], {
    stdout: "pipe",
    stderr: "pipe",
    cwd: opts.cwd,
    env: { PATH: opts.path ?? process.env.PATH ?? "", HOME: opts.home ?? scratch, ...(opts.cdpath === undefined ? {} : { CDPATH: opts.cdpath }) },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

describe("the launcher", () => {
  test("runs the source of its repository and passes the arguments through", async () => {
    expect(await launch(["search", "a b", "--json"])).toEqual({ stdout: "stub search,a b,--json\n", stderr: "", code: 0 });
  });

  test("finds the repository through a symlink, relative or absolute, even through a chain", async () => {
    const elsewhere = join(scratch, "on-path");
    mkdirSync(elsewhere);
    symlinkSync(join(root, "bin", "search-router"), join(elsewhere, "absolute"));
    symlinkSync("absolute", join(elsewhere, "chained"));
    mkdirSync(join(root, "tools"));
    symlinkSync("../bin/search-router", join(root, "tools", "relative"));
    for (const link of [join(elsewhere, "absolute"), join(elsewhere, "chained"), join(root, "tools", "relative")]) {
      expect(await launch(["q"], { launcher: link })).toEqual({ stdout: "stub q\n", stderr: "", code: 0 });
    }
  });

  test("finds the repository when CDPATH is set and the launcher is called by a relative path", async () => {
    // With CDPATH naming a directory that holds `bin`, a plain `cd bin` prints the directory it found.
    const link = join(root, "tools");
    mkdirSync(link);
    symlinkSync("../bin/search-router", join(link, "relative"));
    for (const [launcher, cwd] of [["bin/search-router", root], ["tools/relative", root], ["./search-router", join(root, "bin")]] as const) {
      expect(await launch(["q"], { launcher, cwd, cdpath: `${root}:${scratch}` })).toEqual({ stdout: "stub q\n", stderr: "", code: 0 });
    }
  });

  test("finds the repository in a directory whose name has a space", async () => {
    const spaced = join(scratch, "my repo");
    mkdirSync(join(spaced, "bin"), { recursive: true });
    mkdirSync(join(spaced, "src"));
    copyFileSync(LAUNCHER, join(spaced, "bin", "search-router"));
    chmodSync(join(spaced, "bin", "search-router"), 0o755);
    writeFileSync(join(spaced, "src", "cli.ts"), `console.log("spaced " + process.argv.slice(2).join(","));\n`);
    expect(await launch(["q"], { launcher: join(spaced, "bin", "search-router") })).toEqual({ stdout: "spaced q\n", stderr: "", code: 0 });
  });

  test("writes nothing into the repository", async () => {
    await launch(["q"]);
    expect(existsSync(join(root, "dist"))).toBe(false);
  });

  test("finds bun in $HOME/.bun/bin when it is not on PATH", async () => {
    const home = join(scratch, "home");
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    symlinkSync(process.execPath, join(home, ".bun", "bin", "bun"));
    expect(await launch(["q"], { path: "/usr/bin:/bin", home })).toEqual({ stdout: "stub q\n", stderr: "", code: 0 });
  });

  test("with no bun anywhere it says so", async () => {
    const run = await launch(["q"], { path: "/usr/bin:/bin", home: join(scratch, "empty-home") });
    // The machine's own /opt/homebrew/bin/bun may exist; then it runs, which is the fallback working.
    if (existsSync("/opt/homebrew/bin/bun")) expect(run.stdout).toBe("stub q\n");
    else expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 127, stderr: expect.stringContaining("bun was not found") });
  });
});
