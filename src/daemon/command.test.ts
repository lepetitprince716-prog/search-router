import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { daemonCommand, type DaemonCommandContext } from "./command.ts";
import { stubAnswerer, tempHome } from "./fakes.ts";
import { startDaemon, type RunningDaemon } from "./server.ts";
import { createState, readState, statePath } from "./state.ts";
import { formatUptime, runningProcesses, statusLines } from "./status.ts";

const FP = "0123456789ab";
const running: RunningDaemon[] = [];
const homes: { cleanup(): void }[] = [];
afterEach(async () => {
  for (const d of running.splice(0)) await d.stop();
  for (const h of homes.splice(0)) h.cleanup();
});

function home(): string {
  const h = tempHome();
  homes.push(h);
  return h.dir;
}

async function begin(dir: string, fingerprint = FP, build = "b1"): Promise<RunningDaemon> {
  const r = await startDaemon({ home: dir, fingerprint, build, answerer: stubAnswerer(), idleMs: 60_000, drainMs: 5000 });
  if (r.type !== "started") throw new Error("expected a new process");
  running.push(r.daemon);
  return r.daemon;
}

function context(dir: string, over: Partial<DaemonCommandContext> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const ctx: DaemonCommandContext = {
    home: dir,
    target: { fingerprint: FP, path: statePath(dir, FP), build: "b1" },
    bypass: null,
    idleError: null,
    spawn: () => {},
    startWaitMs: 3000,
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    now: Date.now,
    ...over,
  };
  return { ctx, out, err };
}

describe("daemon status", () => {
  test("says not running when there is no process", async () => {
    const { ctx, out } = context(home());
    expect(await daemonCommand(["status"], ctx)).toBe(0);
    expect(out).toEqual(["not running"]);
  });

  test("shows pid, port, uptime and requests served, and never the token", async () => {
    const dir = home();
    const daemon = await begin(dir);
    const token = readState(statePath(dir, FP))!.token;
    const { ctx, out } = context(dir);
    expect(await daemonCommand(["status"], ctx)).toBe(0);
    expect(out.length).toBe(1);
    expect(out[0]).toContain(`pid ${process.pid}`);
    expect(out[0]).toContain(`port ${daemon.port}`);
    expect(out[0]).toMatch(/up \d+s/);
    expect(out[0]).toContain("0 requests served");
    expect(out[0]).toContain("(this caller)");
    expect(out.join("\n")).not.toContain(token);
  });

  test("a stale state file is reported as not running and removed", async () => {
    const dir = home();
    const dead = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const port = dead.port as number;
    await dead.stop(true);
    const path = statePath(dir, FP);
    createState(path, { pid: 1, port, token: "t", build: "b1", startedAt: 1 });
    const { ctx, out } = context(dir);
    await daemonCommand(["status"], ctx);
    expect(out).toEqual(["not running"]);
    expect(existsSync(path)).toBe(false);
  });

  test("a file another process wrote while the health check was waiting is not removed", async () => {
    const dir = home();
    const hanging = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Bun.sleep(3000).then(() => new Response("")) });
    try {
      const path = statePath(dir, FP);
      createState(path, { pid: 1, port: hanging.port as number, token: "old", build: "b1", startedAt: 1 });
      const pending = runningProcesses(dir, FP, "b1");
      await Bun.sleep(150);
      unlinkSync(path);
      createState(path, { pid: 2, port: 3, token: "newer", build: "b1", startedAt: 4 });
      expect(await pending).toEqual([]);
      expect(readState(path)?.token).toBe("newer");
    } finally {
      await hanging.stop(true);
    }
  });

  test("a process of another fingerprint or build is listed and marked", async () => {
    const dir = home();
    await begin(dir, "ffffffffffff", "b0");
    const found = await runningProcesses(dir, FP, "b1");
    expect(found.map((p) => [p.fingerprint, p.mine, p.outdated])).toEqual([["ffffffffffff", false, true]]);
    const [line] = statusLines(found, Date.now());
    expect(line).not.toContain("(this caller)");
    expect(line).toContain("replaced on next use");
  });
});

describe("daemon status and the log", () => {
  async function withLog(dir: string, lines: () => number, fingerprint = FP): Promise<void> {
    const r = await startDaemon({ home: dir, fingerprint, build: "b1", answerer: stubAnswerer(), idleMs: 60_000, drainMs: 5000, logLines: lines });
    if (r.type !== "started") throw new Error("expected a new process");
    running.push(r.daemon);
  }

  test("shows the log path and the lines written since the process started", async () => {
    const dir = home();
    let written = 0;
    await withLog(dir, () => written);
    const { ctx, out } = context(dir);
    await daemonCommand(["status"], ctx);
    expect(out[0]).toContain(`log ${dir}/daemon-${FP}.log  0 lines this run`);
    written = 1;
    const again = context(dir);
    await daemonCommand(["status"], again.ctx);
    expect(again.out[0]).toContain("1 line this run");
    written = 12;
    const found = await runningProcesses(dir, FP, "b1");
    expect(found[0]!.log).toEqual({ path: `${dir}/daemon-${FP}.log`, lines: 12 });
  });

  test("a process without a log (older than the log, or one that could not open it) says so", async () => {
    const dir = home();
    await begin(dir);
    const { ctx, out } = context(dir);
    await daemonCommand(["status"], ctx);
    expect(out[0]).toContain("no log");
    expect(out[0]).not.toContain("daemon-");
  });

  test("each process shows its own log", async () => {
    const dir = home();
    await withLog(dir, () => 3);
    await withLog(dir, () => 5, "ffffffffffff");
    const lines = statusLines(await runningProcesses(dir, FP, "b1"), Date.now());
    expect(lines.find((l) => l.includes("fingerprint ffffffffffff"))).toContain("daemon-ffffffffffff.log  5 lines");
    expect(lines.find((l) => l.includes(`fingerprint ${FP}`))).toContain(`daemon-${FP}.log  3 lines`);
  });
});

describe("daemon stop", () => {
  test("stops every process in the home and removes the files", async () => {
    const dir = home();
    const a = await begin(dir);
    const b = await begin(dir, "ffffffffffff");
    const { ctx, out } = context(dir);
    expect(await daemonCommand(["stop"], ctx)).toBe(0);
    await Promise.all([a.stopped, b.stopped]);
    expect(out.length).toBe(2);
    expect(out.every((l) => l.startsWith("stopped"))).toBe(true);
    const after = context(dir);
    await daemonCommand(["status"], after.ctx);
    expect(after.out).toEqual(["not running"]);
  });

  test("with nothing running it says so and succeeds", async () => {
    const { ctx, out } = context(home());
    expect(await daemonCommand(["stop"], ctx)).toBe(0);
    expect(out).toEqual(["not running"]);
  });
});

describe("daemon start", () => {
  test("a live process of this build is left alone", async () => {
    const dir = home();
    await begin(dir);
    let spawned = 0;
    const { ctx, out } = context(dir, { spawn: () => void spawned++ });
    expect(await daemonCommand(["start"], ctx)).toBe(0);
    expect(spawned).toBe(0);
    expect(out[0]).toContain("running");
  });

  test("starts one and waits until it answers", async () => {
    const dir = home();
    const { ctx, out } = context(dir, { spawn: () => void begin(dir) });
    expect(await daemonCommand(["start"], ctx)).toBe(0);
    expect(out[0]).toContain("running");
  });

  test("reports a process that never comes up", async () => {
    const { ctx, err } = context(home(), { startWaitMs: 150 });
    expect(await daemonCommand(["start"], ctx)).toBe(1);
    expect(err[0]).toContain("did not answer");
  });

  test("a bad idle setting is reported at once and nothing is started", async () => {
    let spawned = 0;
    const { ctx, err } = context(home(), { idleError: "SEARCH_ROUTER_DAEMON_IDLE_MIN must be a positive number of minutes", spawn: () => void spawned++ });
    expect(await daemonCommand(["start"], ctx)).toBe(2);
    expect(spawned).toBe(0);
    expect(err).toEqual(["SEARCH_ROUTER_DAEMON_IDLE_MIN must be a positive number of minutes"]);
  });

  test("is refused while the background process is bypassed", async () => {
    const { ctx, err } = context(home(), { bypass: "SEARCH_ROUTER_FAULTS is set" });
    expect(await daemonCommand(["start"], ctx)).toBe(2);
    expect(err[0]).toContain("SEARCH_ROUTER_FAULTS is set");
  });
});

describe("usage", () => {
  test("an unknown subcommand or extra words are refused", async () => {
    for (const args of [[], ["restart"], ["status", "now"]]) {
      const { ctx, err } = context(home());
      expect(await daemonCommand(args, ctx)).toBe(2);
      expect(err[0]).toContain("usage");
    }
  });

  test("uptime is written short", () => {
    expect(formatUptime(5_000)).toBe("5s");
    expect(formatUptime(125_000)).toBe("2m 5s");
    expect(formatUptime(3_700_000)).toBe("1h 1m");
  });
});
