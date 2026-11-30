// The background process itself: listens on the loopback address on a port the system picks, publishes its
// state file, answers `/search` and `/read`, and leaves after a quiet period or on `/stop`.
import { randomBytes } from "node:crypto";
import type { ExecConfig } from "../route/execute.ts";
import type { Answerer } from "../runtime/runtime.ts";
import { readHealth, requestStop, waitUntilGone } from "./client.ts";
import { createHandler } from "./handler.ts";
import { createState, readState, removeMalformedState, removeState, statePath, type DaemonState } from "./state.ts";

export const DEFAULT_IDLE_MS = 30 * 60_000;
/** How long a new process waits for an old one of another build to leave before it takes over. */
const TAKEOVER_WAIT_MS = 3000;
/** After requests in flight have finished, how long the answers they sent get to leave before connections are closed. */
const FLUSH_MS = 500;

/** One day. Far below what a timer can hold (2^31 - 1 ms is about 24.8 days), so a value that passes cannot overflow it. */
export const MAX_IDLE_MIN = 1440;

/** `SEARCH_ROUTER_DAEMON_IDLE_MIN`: minutes of quiet before the process leaves; a positive number up to 1440. */
export function parseIdleMs(text: string | undefined): { ok: true; idleMs: number } | { ok: false; error: string } {
  if (text === undefined || text === "") return { ok: true, idleMs: DEFAULT_IDLE_MS };
  const minutes = Number(text);
  if (!/^\d+(\.\d+)?$/.test(text) || !Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_IDLE_MIN) {
    return { ok: false, error: `SEARCH_ROUTER_DAEMON_IDLE_MIN must be a positive number of minutes, at most ${MAX_IDLE_MIN}, got "${text}"` };
  }
  return { ok: true, idleMs: Math.max(1, Math.round(minutes * 60_000)) };
}

/** The longest a request may legitimately run, as the CLI's own timeouts see it, plus the same 5 s margin the CLI adds. */
export function drainMs(config: Pick<ExecConfig, "deadlineMs" | "callTimeoutMs">): number {
  return Math.max(config.deadlineMs, 3 * config.callTimeoutMs) + 5000;
}

export interface DaemonOptions {
  home: string;
  fingerprint: string;
  build: string;
  answerer: Answerer;
  idleMs: number;
  /**
   * On `/stop` and on the idle exit, how long requests already in flight may take to finish before the process
   * closes anyway: the longest a request may legitimately run (the search deadline, or three readers one after
   * the other for a read) plus a margin.
   */
  drainMs: number;
  /** Lines written to the process's log so far; leave out when it has none. Shown by `/health`. */
  logLines?: () => number;
}

export interface RunningDaemon {
  port: number;
  /** Resolves once the process has stopped listening and removed its state file. */
  stopped: Promise<void>;
  stop(): Promise<void>;
}

export type StartResult = { type: "started"; daemon: RunningDaemon } | { type: "already-running"; state: DaemonState };

/**
 * Clears the way for a new process. Returns the live process to defer to when one with the same build runs;
 * otherwise removes a dead file, or asks a live one of another build to stop, and returns null.
 */
async function deferTo(path: string, build: string): Promise<DaemonState | null> {
  const existing = readState(path);
  if (existing === null) {
    removeMalformedState(path);
    return null;
  }
  const health = await readHealth(existing);
  if (health === null) {
    removeState(path, existing);
    return null;
  }
  if (existing.build === build) return existing;
  await requestStop(existing);
  if (!(await waitUntilGone(path, existing.token, TAKEOVER_WAIT_MS))) removeState(path, existing);
  return null;
}

export async function startDaemon(options: DaemonOptions): Promise<StartResult> {
  const path = statePath(options.home, options.fingerprint);
  const token = randomBytes(32).toString("hex");
  const startedAt = Date.now();
  let inFlight = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let stopping: Promise<void> | null = null;
  let markStopped: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    markStopped = resolve;
  });

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      clearTimeout(idleTimer);
      // Stop listening first; requests already taken keep running and are answered. Only what is still
      // running after `drainMs` is cut off.
      const listening = server.stop();
      const deadline = Date.now() + options.drainMs;
      while (inFlight > 0 && Date.now() < deadline) await Bun.sleep(20);
      if (inFlight === 0) await Promise.race([listening, Bun.sleep(FLUSH_MS)]); // the last answers are on their way out
      await server.stop(true);
      removeState(path, { pid: process.pid, token });
      markStopped();
    })();
    return stopping;
  };

  const armIdle = (): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => void (inFlight > 0 ? armIdle() : stop()), options.idleMs);
  };

  const handler = createHandler({
    answerer: options.answerer,
    token,
    pid: process.pid,
    build: options.build,
    startedAt,
    ...(options.logLines === undefined ? {} : { logLines: options.logLines }),
    onRequest() {
      inFlight++;
      clearTimeout(idleTimer);
      return () => {
        inFlight--;
        if (stopping === null) armIdle();
      };
    },
    // The answer to `/stop` is on its way out first.
    onStop: () => void setTimeout(() => void stop(), 10),
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // The longest answer is a read that tries three readers one after the other.
    idleTimeout: 255,
    maxRequestBodySize: 1024 * 1024,
    fetch: handler,
  });
  const state: DaemonState = { pid: process.pid, port: server.port as number, token, build: options.build, startedAt };

  // Two processes starting together: the file is created exclusively, and the loser defers to the winner.
  for (let attempt = 0; attempt < 3; attempt++) {
    const live = await deferTo(path, options.build);
    if (live !== null) {
      await server.stop(true);
      return { type: "already-running", state: live };
    }
    if (createState(path, state)) {
      armIdle();
      return { type: "started", daemon: { port: state.port, stopped, stop } };
    }
  }
  await server.stop(true);
  throw new Error("could not claim the state file");
}
