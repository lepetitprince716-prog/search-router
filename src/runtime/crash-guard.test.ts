import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installCrashGuard } from "./crash-guard.ts";

type Handler = (error: unknown) => void;

function fakeProcess(): { target: Pick<NodeJS.Process, "on">; handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  const target = {
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
      return target;
    },
  } as unknown as Pick<NodeJS.Process, "on">;
  return { target, handlers };
}

describe("installCrashGuard", () => {
  test("listens for both kinds of unhandled error and writes one redacted line for each", () => {
    const { target, handlers } = fakeProcess();
    const lines: string[] = [];
    installCrashGuard((line) => lines.push(line), () => ["exa-0123456789"], target);
    expect([...handlers.keys()].sort()).toEqual(["uncaughtException", "unhandledRejection"]);
    handlers.get("unhandledRejection")!(new Error("failed https://x.test/s?q=private with exa-0123456789"));
    handlers.get("uncaughtException")!(new Error("Authorization: Bearer abcdef123456"));
    expect(lines).toEqual(["unhandled rejection: failed https://x.test/s with [key]", "uncaught exception: Authorization: [hidden]"]);
  });

  test("a writer that throws does not throw out of the handler", () => {
    const { target, handlers } = fakeProcess();
    installCrashGuard(() => {
      throw new Error("disk full");
    }, () => [], target);
    expect(() => handlers.get("uncaughtException")!(new Error("x"))).not.toThrow();
  });

  test("a value that is not an Error is written too, and never as a stack", () => {
    const { target, handlers } = fakeProcess();
    const lines: string[] = [];
    installCrashGuard((line) => lines.push(line), () => [], target);
    handlers.get("unhandledRejection")!("a plain string");
    handlers.get("unhandledRejection")!(null);
    expect(lines).toEqual(["unhandled rejection: a plain string", "unhandled rejection: null"]);
  });
});

describe("a real process", () => {
  const FIXTURE = join(import.meta.dir, "guard.fixture.ts");
  const KEY = "exa-test-key-0123456789";
  let home = "";
  afterEach(() => {
    if (home !== "") rmSync(home, { recursive: true, force: true });
    home = "";
  });

  async function run(mode: "daemon" | "server"): Promise<{ stdout: string; stderr: string; code: number }> {
    home = mkdtempSync(join(tmpdir(), "search-router-guard-"));
    const proc = Bun.spawn([process.execPath, "run", FIXTURE, mode, home], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", EXA_API_KEY: KEY },
    });
    const timer = setTimeout(() => proc.kill(), 20_000);
    try {
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { stdout, stderr, code };
    } finally {
      clearTimeout(timer);
      proc.kill();
    }
  }

  const NEVER = [KEY, "private+words", "abcdef123456", "zzzzzz9", "?q=", "?token="];

  test("the background process: an unhandled rejection and an uncaught exception are two log lines, and it still serves", async () => {
    const { stdout, stderr, code } = await run("daemon");
    expect(stdout).toBe("served 200 ok\n");
    expect(code).toBe(0);
    expect(stderr).toBe("");
    const path = join(home, "daemon-0123456789ab.log");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    expect(lines.length).toBe(4);
    expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z unhandled rejection: rejected https:\/\/api\.example\.test\/search with \[key\]$/);
    expect(lines[1]).toMatch(/ uncaught exception: thrown with Authorization: \[hidden\] and \[key\]$/);
    expect(lines[2]).toMatch(/ plain line https:\/\/api\.example\.test\/x$/);
    expect(lines[3]).toMatch(/ written directly$/);
    for (const never of NEVER) expect(lines.join("\n")).not.toContain(never);
  }, 30_000);

  test("the MCP server: the same two errors are two lines on standard error, redacted, and it still serves", async () => {
    const { stdout, stderr, code } = await run("server");
    expect(stdout).toBe("served 200 ok\n");
    expect(code).toBe(0);
    const lines = stderr.trimEnd().split("\n");
    expect(lines).toEqual([
      "unhandled rejection: rejected https://api.example.test/search with [key]",
      "uncaught exception: thrown with Authorization: [hidden] and [key]",
      "plain line https://api.example.test/x",
      "written directly",
    ]);
    for (const never of NEVER) expect(stderr).not.toContain(never);
  }, 30_000);
});
