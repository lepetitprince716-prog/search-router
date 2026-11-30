// The state file of one background process: `$SEARCH_ROUTER_HOME/daemon-<fingerprint>.json`, mode 0600.
// The token in it is the only thing that lets a caller talk to the process; nothing else ever holds it.
import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface DaemonState {
  pid: number;
  port: number;
  token: string;
  build: string;
  startedAt: number;
}

export const STATE_PREFIX = "daemon-";
export const STATE_SUFFIX = ".json";

export function statePath(home: string, fingerprint: string): string {
  return join(home, `${STATE_PREFIX}${fingerprint}${STATE_SUFFIX}`);
}

const FILE_NAME = /^daemon-([0-9a-f]{12})\.json$/;

/** Every state file in the folder, as `{fingerprint, path}`. A folder that does not exist has none. */
export function stateFiles(home: string): { fingerprint: string; path: string }[] {
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const m = FILE_NAME.exec(name);
    return m === null ? [] : [{ fingerprint: m[1]!, path: join(home, name) }];
  });
}

function parseState(value: unknown): DaemonState | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const { pid, port, token, build, startedAt } = v;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1) return null;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  if (typeof token !== "string" || token === "") return null;
  if (typeof build !== "string" || typeof startedAt !== "number" || !Number.isFinite(startedAt)) return null;
  return { pid, port, token, build, startedAt };
}

/** The state, or null when the file is missing or malformed. */
export function readState(path: string): DaemonState | null {
  try {
    return parseState(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/**
 * Creates the file only when none exists, atomically: the content is written to a private temporary name first
 * and linked into place, so a reader never sees half a file and two starting processes cannot both win.
 * Returns false when a file is already there.
 */
export function createState(path: string, state: DaemonState): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  try {
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    unlinkSync(temporary);
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

/**
 * Removes the file that was read as `seen`, and only that one: the file is read again and left alone unless it still
 * holds the same pid and token, so a file another process wrote in the meantime is never removed.
 */
export function removeState(path: string, seen: Pick<DaemonState, "pid" | "token">): void {
  const now = readState(path);
  if (now === null || now.pid !== seen.pid || now.token !== seen.token) return;
  unlinkQuietly(path);
}

/** Removes a file that exists and is not a valid state file. A missing file, or one that has become valid since, is left alone. */
export function removeMalformedState(path: string): void {
  try {
    readFileSync(path, "utf8");
  } catch {
    return; // missing, or not ours to judge
  }
  if (readState(path) === null) unlinkQuietly(path);
}
