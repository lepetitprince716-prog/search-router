import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { readHealth, requestStop, askDaemon } from "./client.ts";
import { SEARCH_RESPONSE, stubAnswerer, tempHome } from "./fakes.ts";
import { isSearchResponse } from "./responses.ts";
import { drainMs, parseIdleMs, startDaemon, type DaemonOptions, type RunningDaemon } from "./server.ts";
import { createState, readState, statePath } from "./state.ts";

const FP = "0123456789ab";
const running: RunningDaemon[] = [];
const homes: { cleanup(): void }[] = [];

afterEach(async () => {
  for (const d of running.splice(0)) await d.stop();
  for (const h of homes.splice(0)) h.cleanup();
});

function options(home: string, over: Partial<DaemonOptions> = {}): DaemonOptions {
  return { home, fingerprint: FP, build: "b1", answerer: stubAnswerer(), idleMs: 60_000, drainMs: 5000, ...over };
}

async function begin(opts: DaemonOptions): Promise<RunningDaemon> {
  const result = await startDaemon(opts);
  if (result.type !== "started") throw new Error("expected a new process");
  running.push(result.daemon);
  return result.daemon;
}

function home(): string {
  const h = tempHome();
  homes.push(h);
  return h.dir;
}

const target = (dir: string, build = "b1") => ({ fingerprint: FP, path: statePath(dir, FP), build });
const SEARCH = { path: "/search", body: { query: "q" }, accepts: isSearchResponse, timeoutMs: 2000 } as const;

describe("starting", () => {
  test("publishes a 0600 state file for this process and answers /health and /search with its token", async () => {
    const dir = home();
    const daemon = await begin(options(dir));
    const path = statePath(dir, FP);
    const state = readState(path);
    expect(state).toMatchObject({ pid: process.pid, port: daemon.port, build: "b1" });
    expect(state!.token).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await readHealth(state!)).toMatchObject({ pid: process.pid, build: "b1", requests: 0 });
    expect(await askDaemon(target(dir), SEARCH)).toEqual(SEARCH_RESPONSE);
    expect((await readHealth(state!))?.requests).toBe(1);
  });

  test("a starting process that finds a live one of the same fingerprint and build exits at once", async () => {
    const dir = home();
    await begin(options(dir));
    const first = readState(statePath(dir, FP))!;
    const second = await startDaemon(options(dir));
    expect(second).toEqual({ type: "already-running", state: first });
    expect(readState(statePath(dir, FP))).toEqual(first);
    expect(readdirSync(dir)).toEqual([`daemon-${FP}.json`]);
  });

  test("two processes starting together leave exactly one", async () => {
    const dir = home();
    const results = await Promise.all([startDaemon(options(dir)), startDaemon(options(dir)), startDaemon(options(dir))]);
    for (const r of results) if (r.type === "started") running.push(r.daemon);
    expect(results.filter((r) => r.type === "started").length).toBe(1);
    expect(results.filter((r) => r.type === "already-running").length).toBe(2);
    expect(readdirSync(dir)).toEqual([`daemon-${FP}.json`]);
  });

  test("a different fingerprint is a different process with its own file", async () => {
    const dir = home();
    await begin(options(dir));
    await begin(options(dir, { fingerprint: "ffffffffffff" }));
    expect(readdirSync(dir).sort()).toEqual([`daemon-${FP}.json`, "daemon-ffffffffffff.json"]);
  });

  test("a stale file whose process is gone is replaced", async () => {
    const dir = home();
    const dead = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const deadPort = dead.port as number;
    await dead.stop(true);
    createState(statePath(dir, FP), { pid: process.pid, port: deadPort, token: "old", build: "b1", startedAt: 1 });
    const daemon = await begin(options(dir));
    expect(readState(statePath(dir, FP))).toMatchObject({ port: daemon.port });
    expect(readState(statePath(dir, FP))!.token).not.toBe("old");
  });

  test("a live process of another build is asked to stop and replaced", async () => {
    const dir = home();
    const old = await begin(options(dir, { build: "b1" }));
    const fresh = await begin(options(dir, { build: "b2" }));
    await old.stopped;
    expect(fresh.port).not.toBe(old.port);
    expect(readState(statePath(dir, FP))).toMatchObject({ port: fresh.port, build: "b2" });
  });
});

describe("leaving", () => {
  test("exits after the idle time and removes its state file", async () => {
    const dir = home();
    const daemon = await begin(options(dir, { idleMs: 80 }));
    await daemon.stopped;
    expect(readState(statePath(dir, FP))).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a request puts the idle exit off", async () => {
    const dir = home();
    const IDLE_MS = 1000;
    let stopped = false;
    const daemon = await begin(options(dir, { idleMs: IDLE_MS }));
    void daemon.stopped.then(() => (stopped = true));
    // A request every quarter of the idle time keeps the process up for twice the idle time: it would have left at
    // IDLE_MS without them. The check is on the clock the process itself ran by, so a slow machine only lengthens the
    // test; it fails when one wait overruns by three quarters of the idle time.
    const begun = Date.now();
    while (Date.now() - begun < 2 * IDLE_MS) {
      expect(await askDaemon(target(dir), SEARCH)).not.toBeNull();
      expect(stopped).toBe(false);
      await Bun.sleep(IDLE_MS / 4);
    }
    await daemon.stopped;
    expect(stopped).toBe(true);
  }, 20_000);

  test("a health check does not count as a request", async () => {
    const dir = home();
    const daemon = await begin(options(dir, { idleMs: 200 }));
    const state = readState(statePath(dir, FP))!;
    await Bun.sleep(120);
    await readHealth(state);
    await daemon.stopped;
    expect(readState(statePath(dir, FP))).toBeNull();
  });

  test("a request in flight is not cut off by the idle timer", async () => {
    const dir = home();
    const slow = stubAnswerer({
      async search() {
        await Bun.sleep(300);
        return SEARCH_RESPONSE;
      },
    });
    await begin(options(dir, { idleMs: 100, answerer: slow }));
    expect(await askDaemon(target(dir), SEARCH)).toEqual(SEARCH_RESPONSE);
  });

  test("/stop ends it and removes the state file", async () => {
    const dir = home();
    const daemon = await begin(options(dir));
    expect(await requestStop(readState(statePath(dir, FP))!)).toBe(true);
    await daemon.stopped;
    expect(readState(statePath(dir, FP))).toBeNull();
  });

  test("an old process does not remove a newer process's file", async () => {
    const dir = home();
    const daemon = await begin(options(dir));
    const path = statePath(dir, FP);
    // Another process took over the file while this one still ran.
    const { unlinkSync } = await import("node:fs");
    unlinkSync(path);
    createState(path, { pid: 1, port: 2, token: "newer", build: "b9", startedAt: 3 });
    await daemon.stop();
    expect(readState(path)?.token).toBe("newer");
  });
});

describe("stopping", () => {
  // Longer than the 2 s that a stop used to wait before it closed everything.
  const SLOW_MS = 2400;

  /** A search that signals when the process has taken it, so no test has to guess how long a request needs to arrive. */
  function searchThatTakes(ms: number) {
    let taken: () => void = () => {};
    const hasTaken = new Promise<void>((resolve) => {
      taken = resolve;
    });
    const answerer = stubAnswerer({
      async search() {
        taken();
        await Bun.sleep(ms);
        return SEARCH_RESPONSE;
      },
    });
    return { answerer, hasTaken };
  }

  test("a request already in flight is answered, and the process leaves once it has", async () => {
    const dir = home();
    const { answerer, hasTaken } = searchThatTakes(SLOW_MS);
    const daemon = await begin(options(dir, { answerer }));
    const state = readState(statePath(dir, FP))!;
    const pending = askDaemon(target(dir), { ...SEARCH, timeoutMs: 20_000 });
    await hasTaken;
    expect(await requestStop(state)).toBe(true);
    // It stops taking anything new while the request it has is still running: poll until a health check is refused.
    const refused = async (): Promise<boolean> => (await readHealth(state, 300)) === null;
    const limit = Date.now() + 20_000;
    while (!(await refused()) && Date.now() < limit) await Bun.sleep(20);
    expect(await refused()).toBe(true);
    expect(await pending).toEqual(SEARCH_RESPONSE);
    await daemon.stopped;
    expect(readState(statePath(dir, FP))).toBeNull();
  }, 30_000);

  test("what is still running after the drain time is cut off, and the process leaves", async () => {
    const dir = home();
    const DRAIN_MS = 300;
    const { answerer, hasTaken } = searchThatTakes(30_000);
    const daemon = await begin(options(dir, { answerer, drainMs: DRAIN_MS }));
    const pending = askDaemon(target(dir), { ...SEARCH, timeoutMs: 20_000 });
    await hasTaken;
    const stopAt = performance.now();
    await daemon.stop();
    const took = performance.now() - stopAt;
    // Not before the drain time (a timer never fires early; a little less for rounding), and long before the 30 s the
    // search would have taken, which is all an upper bound can honestly say on a slow machine.
    expect(took).toBeGreaterThanOrEqual(DRAIN_MS - 50);
    expect(took).toBeLessThan(20_000);
    expect(await pending).toBeNull();
    expect(readState(statePath(dir, FP))).toBeNull();
  }, 40_000);
});

describe("idle setting", () => {
  test("parses minutes, defaults to 30, and refuses anything else", () => {
    expect(parseIdleMs(undefined)).toEqual({ ok: true, idleMs: 1_800_000 });
    expect(parseIdleMs("")).toEqual({ ok: true, idleMs: 1_800_000 });
    expect(parseIdleMs("2")).toEqual({ ok: true, idleMs: 120_000 });
    expect(parseIdleMs("0.5")).toEqual({ ok: true, idleMs: 30_000 });
    for (const bad of ["0", "-1", "soon", "1e3", "5m"]) expect(parseIdleMs(bad).ok).toBe(false);
  });

  test("is at most a day: a larger value is an error, never a timer that overflows", () => {
    expect(parseIdleMs("1440")).toEqual({ ok: true, idleMs: 86_400_000 });
    for (const bad of ["1440.1", "1441", "50000", "99999999999999999999", "9".repeat(400)]) {
      const parsed = parseIdleMs(bad);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain("SEARCH_ROUTER_DAEMON_IDLE_MIN");
    }
  });

  test("the longest accepted value keeps the process up instead of firing at once", async () => {
    const parsed = parseIdleMs("1440");
    if (!parsed.ok) throw new Error("1440 must be accepted");
    const daemon = await begin(options(home(), { idleMs: parsed.idleMs }));
    let stopped = false;
    void daemon.stopped.then(() => (stopped = true));
    await Bun.sleep(150);
    expect(stopped).toBe(false);
  });
});

describe("drain time", () => {
  test("covers the search deadline and three readers one after the other, plus a margin", () => {
    expect(drainMs({ deadlineMs: 10_000, callTimeoutMs: 8000 })).toBe(29_000);
    expect(drainMs({ deadlineMs: 60_000, callTimeoutMs: 8000 })).toBe(65_000);
  });
});
