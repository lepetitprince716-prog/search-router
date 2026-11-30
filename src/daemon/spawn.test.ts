import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonCommandLine } from "./spawn.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "search-router-spawn-")));
  dirs.push(dir);
  return dir;
}

describe("daemonCommandLine", () => {
  test("is the runtime, the entry file and `daemon run`", () => {
    expect(daemonCommandLine("/x/y/cli.ts")).toEqual([process.execPath, "/x/y/cli.ts", "daemon", "run"]);
  });

  test("by default the entry is the file Bun started", () => {
    expect(daemonCommandLine()).toEqual([process.execPath, Bun.main, "daemon", "run"]);
  });
});

/** A one-file program that prints what Bun started and what `daemonCommandLine()` would start. */
function probe(dir: string): string {
  const file = join(dir, "probe.ts");
  writeFileSync(file, `import { daemonCommandLine } from ${JSON.stringify(join(import.meta.dir, "spawn.ts"))};\nconsole.log(JSON.stringify({ main: Bun.main, command: daemonCommandLine() }));\n`);
  return file;
}

async function run(args: string[]): Promise<{ main: string; command: string[] }> {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "" } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${args.join(" ")} exited ${code}: ${err}`);
  return JSON.parse(out) as { main: string; command: string[] };
}

describe("the process that is started is the file that is running", () => {
  test("from source", async () => {
    const file = probe(scratch());
    const seen = await run([process.execPath, file]);
    expect(seen.main).toBe(file);
    expect(seen.command).toEqual([process.execPath, file, "daemon", "run"]);
  });
});
