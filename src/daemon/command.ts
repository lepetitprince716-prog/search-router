// `daemon status | stop | start`. The effects (starting a process, the clock, output) are injected so the tests need no real process.
import { readHealth, requestStop, waitUntilGone, type DaemonTarget } from "./client.ts";
import { readState } from "./state.ts";
import { runningProcesses, statusLines } from "./status.ts";

export const DAEMON_USAGE = "  daemon status | stop | start";

export interface DaemonCommandContext {
  home: string;
  target: DaemonTarget;
  /** Why the background process is not used here (`bypassReason`), or null. */
  bypass: string | null;
  /** What is wrong with `SEARCH_ROUTER_DAEMON_IDLE_MIN`, or null: a process started with it would exit at once, so `start` reports it instead of waiting. */
  idleError: string | null;
  spawn(): void;
  /** How long `start` waits for the new process to answer. */
  startWaitMs: number;
  out(line: string): void;
  err(line: string): void;
  now(): number;
}

async function printStatus(ctx: DaemonCommandContext): Promise<void> {
  const found = await runningProcesses(ctx.home, ctx.target.fingerprint, ctx.target.build);
  for (const line of statusLines(found, ctx.now())) ctx.out(line);
}

async function stop(ctx: DaemonCommandContext): Promise<number> {
  const found = await runningProcesses(ctx.home, ctx.target.fingerprint, ctx.target.build);
  if (found.length === 0) {
    ctx.out("not running");
    return 0;
  }
  let code = 0;
  for (const p of found) {
    const asked = await requestStop(p.state);
    if (asked && (await waitUntilGone(p.path, p.state.token, 5000))) ctx.out(`stopped  pid ${p.state.pid}`);
    else {
      ctx.err(`pid ${p.state.pid} did not stop`);
      code = 1;
    }
  }
  return code;
}

async function start(ctx: DaemonCommandContext): Promise<number> {
  if (ctx.bypass !== null) {
    ctx.err(`no background process is started: ${ctx.bypass}`);
    return 2;
  }
  if (ctx.idleError !== null) {
    ctx.err(ctx.idleError);
    return 2;
  }
  const existing = readState(ctx.target.path);
  if (existing !== null && existing.build !== ctx.target.build) {
    // Another build: it leaves first, then a new one takes its place.
    await requestStop(existing);
    await waitUntilGone(ctx.target.path, existing.token, 3000);
  }
  const alreadyUp = async (): Promise<boolean> => {
    const state = readState(ctx.target.path);
    return state !== null && state.build === ctx.target.build && (await readHealth(state)) !== null;
  };
  if (!(await alreadyUp())) {
    ctx.spawn();
    const deadline = Date.now() + ctx.startWaitMs;
    while (!(await alreadyUp())) {
      if (Date.now() >= deadline) {
        ctx.err(`the background process did not answer within ${Math.round(ctx.startWaitMs / 1000)} s`);
        return 1;
      }
      await Bun.sleep(100);
    }
  }
  await printStatus(ctx);
  return 0;
}

export async function daemonCommand(args: readonly string[], ctx: DaemonCommandContext): Promise<number> {
  const [sub, ...extra] = args;
  if (extra.length > 0 || (sub !== "status" && sub !== "stop" && sub !== "start")) {
    ctx.err(`usage:\n${DAEMON_USAGE}`);
    return 2;
  }
  if (sub === "status") {
    await printStatus(ctx);
    return 0;
  }
  return sub === "stop" ? stop(ctx) : start(ctx);
}
