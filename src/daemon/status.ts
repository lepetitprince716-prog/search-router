// What is running in a router home: one entry per state file whose process answers. A file whose process does
// not answer is stale and is removed on the way. Never shows the token.
import { readHealth } from "./client.ts";
import { logPath } from "./log.ts";
import { readState, removeMalformedState, removeState, stateFiles, type DaemonState } from "./state.ts";

export interface RunningProcess {
  state: DaemonState;
  fingerprint: string;
  path: string;
  requests: number;
  /** The process's log file and the lines it wrote since it started; null for a process without one. */
  log: { path: string; lines: number } | null;
  /** This caller would use it: same fingerprint. */
  mine: boolean;
  /** Started from other code, or by another Bun version, than the caller runs; the next call replaces it. */
  outdated: boolean;
}

export async function runningProcesses(home: string, myFingerprint: string, myBuild: string): Promise<RunningProcess[]> {
  const found: RunningProcess[] = [];
  for (const { fingerprint, path } of stateFiles(home)) {
    const state = readState(path);
    if (state === null) {
      removeMalformedState(path);
      continue;
    }
    const health = await readHealth(state);
    if (health === null) {
      removeState(path, state);
      continue;
    }
    const log = health.logLines === undefined ? null : { path: logPath(home, fingerprint), lines: health.logLines };
    found.push({ state, fingerprint, path, requests: health.requests, log, mine: fingerprint === myFingerprint, outdated: state.build !== myBuild });
  }
  return found;
}

export function formatUptime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/** One line per process, or one line saying none runs. */
export function statusLines(processes: readonly RunningProcess[], now: number): string[] {
  if (processes.length === 0) return ["not running"];
  return processes.map((p) => {
    const parts = [
      `running  pid ${p.state.pid}  port ${p.state.port}  up ${formatUptime(now - p.state.startedAt)}  ${p.requests} requests served`,
      `fingerprint ${p.fingerprint}${p.mine ? " (this caller)" : ""}`,
    ];
    parts.push(p.log === null ? "no log" : `log ${p.log.path}  ${p.log.lines} ${p.log.lines === 1 ? "line" : "lines"} this run`);
    if (p.outdated) parts.push("code or Bun version changed since it started, replaced on next use");
    return parts.join("  ");
  });
}
