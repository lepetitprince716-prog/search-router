// Real processes, no network: the CLI against an in-test process answering with canned objects, and a real
// background process started the way the CLI starts it. Backends and readers are never called.
//
// A CLI child that fails to find the in-test process (say a source file was saved during the run, which changes the
// build) would answer in-process and start a background process of its own. So every child gets the same safety net:
// all proxy variables point at a local listener that drops every connection (the CLI's own backends honour them,
// and one test below shows it), no warm-up, and a short idle time, so a stray one can only leave quickly.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { allBackends } from "../backends/registry.ts";
import { createKeyStore } from "../keys/store.ts";
import { readView } from "../read/view.ts";
import { searchView } from "../route/view.ts";
import { buildStamp } from "./build.ts";
import { readHealth, requestStop, waitUntilGone } from "./client.ts";
import { READ_RESPONSE, SEARCH_RESPONSE, stubAnswerer, tempHome } from "./fakes.ts";
import { fingerprint } from "./fingerprint.ts";
import { logPath } from "./log.ts";
import { daemonCommandLine, spawnDaemon } from "./spawn.ts";
import { startDaemon, type RunningDaemon } from "./server.ts";
import { readState, removeState, stateFiles, statePath } from "./state.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");
const REGISTERED = allBackends(createKeyStore({ env: () => undefined, home: "/nonexistent/search-router-test" })).map((b) => b.id);
const ALL_FAILED = REGISTERED.map((id) => `${id}=failed`).join(",");

/** What a stray background process is allowed to live: six seconds. */
const STRAY_IDLE_MIN = "0.1";
const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

let sink: { port: number; stop(force?: boolean): void };
let sinkConnections = 0;
beforeAll(() => {
  sink = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        sinkConnections++;
        socket.end();
      },
      data() {},
    },
  });
});
afterAll(() => sink.stop(true));

let home: ReturnType<typeof tempHome>;
const running: RunningDaemon[] = [];
beforeEach(() => {
  home = tempHome();
  sinkConnections = 0;
});
afterEach(async () => {
  for (const d of running.splice(0)) await d.stop();
  await stopStrays();
  home.cleanup();
});

/** The whole environment of a CLI child: nothing is inherited, so no key, no real proxy, no real home. */
function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const proxy = `http://127.0.0.1:${sink.port}`;
  return {
    PATH: process.env.PATH ?? "",
    SEARCH_ROUTER_HOME: home.dir,
    SEARCH_ROUTER_NO_WARM: "1",
    SEARCH_ROUTER_DAEMON_IDLE_MIN: STRAY_IDLE_MIN,
    ...Object.fromEntries(PROXY_VARS.map((name) => [name, proxy])),
    ...extra,
  };
}

async function cli(args: string[], extra: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn([process.execPath, "run", CLI, ...args], { stdout: "pipe", stderr: "pipe", env: childEnv(extra) });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

/** Stops every process in the test home that is not this test process, and waits for it to leave. */
async function stopStrays(): Promise<void> {
  for (const { path } of stateFiles(home.dir)) {
    const state = readState(path);
    if (state === null || state.pid === process.pid) continue;
    if (await requestStop(state)) await waitUntilGone(path, state.token, 5000);
    else removeState(path, state); // not answering: gone already
  }
}

/** A process in this test answering for a CLI child. Its fingerprint comes from the very environment the child gets. */
async function liveProcessForCli(over: { build?: string; childExtra?: Record<string, string> } = {}): Promise<ReturnType<typeof stubAnswerer>> {
  const answerer = stubAnswerer();
  const env = childEnv(over.childExtra);
  const result = await startDaemon({
    home: home.dir,
    fingerprint: fingerprint((name) => env[name]),
    build: over.build ?? buildStamp(),
    answerer,
    idleMs: 60_000,
    drainMs: 5000,
  });
  if (result.type !== "started") throw new Error("expected a new process");
  running.push(result.daemon);
  return answerer;
}

function liveFingerprint(): string {
  const env = childEnv();
  return fingerprint((name) => env[name]);
}

describe("the CLI against a live background process", () => {
  test("search --json --verbose prints exactly what the in-process path would print for that object, --json its agent view, and nothing is searched in the CLI", async () => {
    const answerer = await liveProcessForCli();
    const { stdout, stderr, code } = await cli(["search", "hedged requests tail latency", "--json", "--verbose"]);
    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(`${JSON.stringify(SEARCH_RESPONSE, null, 2)}\n`);
    const brief = await cli(["search", "hedged requests tail latency", "--json"]);
    expect(brief.stdout).toBe(`${JSON.stringify(searchView(SEARCH_RESPONSE))}\n`);
    expect(answerer.searched.map((r) => r.query)).toEqual(["hedged requests tail latency", "hedged requests tail latency"]);
    expect(sinkConnections).toBe(0);
  });

  test("--no-cache is carried to the background process for search and read; without it noCache is false", async () => {
    const answerer = await liveProcessForCli();
    expect((await cli(["search", "retrieval", "--no-cache"])).code).toBe(0);
    expect((await cli(["read", "https://example.com/", "--no-cache"])).code).toBe(0);
    expect((await cli(["search", "retrieval"])).code).toBe(0);
    expect(answerer.options).toEqual([{ noCache: true }, { noCache: true }, { noCache: false }]);
  });

  test("search in text form, with options carried over", async () => {
    const answerer = await liveProcessForCli();
    const { stdout, code } = await cli(["search", "retrieval", "survey", "--need", "verify", "--max", "3", "--site", "example.com"]);
    expect(code).toBe(0);
    expect(stdout).toContain("1. A page  [2026-01-02]");
    expect(stdout).toContain("asked: you hits");
    expect(stdout).not.toContain("12ms");
    expect(answerer.searched[0]).toMatchObject({ query: "retrieval survey", need: "verify", maxResults: 3, site: "example.com" });
    const verbose = await cli(["search", "retrieval", "survey", "--verbose"]);
    expect(verbose.stdout).toContain("answered  (13 ms, kind other)");
    expect(verbose.stdout).toContain("asked: you hits 12ms 1 hits");
  });

  test("read --json, with --max-chars", async () => {
    const answerer = await liveProcessForCli();
    const { stdout, code } = await cli(["read", "https://example.com/", "--json", "--verbose", "--max-chars", "500"]);
    expect(code).toBe(0);
    expect(stdout).toBe(`${JSON.stringify(READ_RESPONSE, null, 2)}\n`);
    const brief = await cli(["read", "https://example.com/", "--json"]);
    expect(brief.stdout).toBe(`${JSON.stringify(readView(READ_RESPONSE, "https://example.com/"))}\n`);
    expect(answerer.read_).toEqual([
      { url: "https://example.com/", maxChars: 500 },
      { url: "https://example.com/", maxChars: undefined },
    ]);
  });

  test("SEARCH_ROUTER_FAULTS bypasses a live process and starts none", async () => {
    const answerer = await liveProcessForCli();
    const { stdout, code } = await cli(["search", "hedged requests tail latency", "--json"], { SEARCH_ROUTER_FAULTS: ALL_FAILED });
    expect(code).toBe(0);
    const response = JSON.parse(stdout) as { verdict: string; asked: Record<string, string> };
    expect(response.verdict).toBe("not_found_in_asked");
    expect(Object.values(response.asked).every((outcome) => outcome === "failed")).toBe(true);
    expect(answerer.searched).toEqual([]);
    expect(readdirSync(home.dir).filter((n) => n.startsWith("daemon-"))).toHaveLength(1); // only the live one, no second
  });

  test("a bad setting is reported as before, whichever path would have answered", async () => {
    await liveProcessForCli();
    const { stderr, code } = await cli(["search", "q"], { SEARCH_ROUTER_HEDGE_MS: "soon" });
    expect(code).toBe(2);
    expect(stderr).toContain("SEARCH_ROUTER_HEDGE_MS must be a whole number");
  });

  test("daemon status and doctor show the process; stop ends it", async () => {
    await liveProcessForCli();
    const state = readState(statePath(home.dir, liveFingerprint()))!;
    const status = await cli(["daemon", "status"]);
    expect(status.stdout).toContain(`pid ${process.pid}`);
    expect(status.stdout).toContain(`port ${state.port}`);
    expect(status.stdout).not.toContain(state.token);
    const doctor = await cli(["doctor"]);
    expect(doctor.stdout).toContain(`background process: running  pid ${process.pid}`);
    expect(doctor.stdout).not.toContain(state.token);
    const stop = await cli(["daemon", "stop"]);
    expect(stop.stdout).toContain("stopped");
    expect((await cli(["daemon", "status"])).stdout.trim()).toBe("not running");
  });

  test("daemon start reports a bad idle setting and starts nothing", async () => {
    const { stderr, code } = await cli(["daemon", "start"], { SEARCH_ROUTER_DAEMON_IDLE_MIN: "50000" });
    expect(code).toBe(2);
    expect(stderr).toContain("SEARCH_ROUTER_DAEMON_IDLE_MIN");
    expect(stateFiles(home.dir)).toEqual([]);
  });
});

describe("a CLI child that misses the live process", () => {
  test("answers in-process through the proxy variables only, and a process it starts has no network and leaves by itself", async () => {
    // The process in this test is of another build, so the child asks it to stop and answers itself: the miss that
    // a source file saved during a run would cause.
    const quick = { SEARCH_ROUTER_DEADLINE_MS: "4000", SEARCH_ROUTER_CALL_TIMEOUT_MS: "2000" };
    const answerer = await liveProcessForCli({ build: "not-the-childs-build", childExtra: quick });
    const { stdout, code } = await cli(["search", "hedged requests tail latency", "--json"], quick);
    expect(code).toBe(0);
    expect(answerer.searched).toEqual([]);
    const response = JSON.parse(stdout) as { hits: unknown[] };
    expect(response.hits).toEqual([]);
    // Every backend that can run without a key tried the only way out it was given.
    expect(sinkConnections).toBeGreaterThan(0);

    // The child started a background process before it exited. It is in the same box: it finds its way nowhere
    // and is stopped here at once rather than after its short idle time.
    const env = childEnv(quick);
    const path = statePath(home.dir, fingerprint((name) => env[name]));
    let stray = readState(path);
    // The file may still be the in-test process's own, which it removes while it stops: wait for the child's.
    for (let i = 0; i < 100 && (stray === null || stray.pid === process.pid); i++) {
      await Bun.sleep(50);
      stray = readState(path);
    }
    expect(stray).not.toBeNull();
    expect(stray!.pid).not.toBe(process.pid);
    await stopStrays();
    expect(readState(path)).toBeNull();
  });
});

describe("a real background process", () => {
  test("starts detached from the caller's environment, a second one exits at once, /stop ends it", async () => {
    // The environment goes to the child only. Changing process.env and deleting the variables afterwards does not
    // undo them on Linux (Bun 1.4.2): every later fetch in this process would still go to the dead proxy.
    const env = childEnv({ SEARCH_ROUTER_DAEMON_IDLE_MIN: "0.5" });
    let second: ReturnType<typeof Bun.spawn> | undefined;
    const path = statePath(home.dir, fingerprint((name) => env[name]));
    try {
      spawnDaemon(CLI, env);
      let state = readState(path);
      for (let i = 0; i < 100 && state === null; i++) {
        await Bun.sleep(50);
        state = readState(path);
      }
      expect(state).not.toBeNull();
      expect(state!.pid).not.toBe(process.pid);
      expect(state!.build).toBe(buildStamp());
      expect(await readHealth(state!)).toMatchObject({ pid: state!.pid, requests: 0 });

      second = Bun.spawn(daemonCommandLine(CLI), { stdio: ["ignore", "ignore", "ignore"], env });
      expect(await second.exited).toBe(0);
      expect(readState(path)).toEqual(state!);

      expect(await requestStop(state!)).toBe(true);
      expect(await waitUntilGone(path, state!.token, 5000)).toBe(true);
    } finally {
      // Whatever failed above: the process spawned here must not outlive the test. One that was still starting is
      // waited for (it is the only one that can be in this home); the idle time bounds the rest.
      if (second !== undefined && second.exitCode === null) second.kill();
      let state = readState(path);
      for (let i = 0; i < 60 && state === null; i++) {
        await Bun.sleep(50);
        state = readState(path);
      }
      if (state !== null) {
        await requestStop(state);
        await waitUntilGone(path, state.token, 5000);
      }
    }
  });

  test("keeps a log file of its own, 0600, and `daemon status` and `doctor` show its path and line count", async () => {
    const env = childEnv({ SEARCH_ROUTER_DAEMON_IDLE_MIN: "0.5" });
    const fp = fingerprint((name) => env[name]);
    const path = statePath(home.dir, fp);
    const proc = Bun.spawn(daemonCommandLine(CLI), { stdio: ["ignore", "ignore", "ignore"], env });
    try {
      let state = readState(path);
      for (let i = 0; i < 100 && state === null; i++) {
        await Bun.sleep(50);
        state = readState(path);
      }
      expect(state).not.toBeNull();
      expect(await readHealth(state!)).toMatchObject({ pid: state!.pid, requests: 0, logLines: 0 });
      const log = logPath(home.dir, fp);
      expect(statSync(log).mode & 0o777).toBe(0o600);

      const status = await cli(["daemon", "status"]);
      expect(status.code).toBe(0);
      expect(status.stdout).toContain(`log ${log}  0 lines this run`);
      const doctor = await cli(["doctor"]);
      expect(doctor.code).toBe(0);
      expect(doctor.stdout).toContain(`background process: running  pid ${state!.pid}`);
      expect(doctor.stdout).toContain(`log ${log}  0 lines this run`);
      expect(await requestStop(state!)).toBe(true);
      expect(await waitUntilGone(path, state!.token, 5000)).toBe(true);
    } finally {
      proc.kill();
    }
  });

  test("refuses to start while faults are injected", async () => {
    const proc = Bun.spawn(daemonCommandLine(CLI), {
      stdio: ["ignore", "ignore", "pipe"],
      env: childEnv({ SEARCH_ROUTER_FAULTS: "you=quota" }),
    });
    expect(await proc.exited).toBe(2);
    expect(await new Response(proc.stderr).text()).toContain("SEARCH_ROUTER_FAULTS");
    expect(readdirSync(home.dir)).toEqual([]);
  });

  test("refuses to start with an idle time that is not a number of minutes up to a day", async () => {
    for (const bad of ["50000", "0", "soon"]) {
      const proc = Bun.spawn(daemonCommandLine(CLI), {
        stdio: ["ignore", "ignore", "pipe"],
        env: childEnv({ SEARCH_ROUTER_DAEMON_IDLE_MIN: bad }),
      });
      expect(await proc.exited).toBe(2);
      expect(await new Response(proc.stderr).text()).toContain("SEARCH_ROUTER_DAEMON_IDLE_MIN");
    }
    expect(readdirSync(home.dir)).toEqual([]);
  });
});
