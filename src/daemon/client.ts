// What a caller does to reach a background process. Nothing here throws: every failure is a `null`, and the caller
// then answers in-process. Requests go through `node:http` to the loopback address on purpose: `fetch` may follow the
// proxy variables, and a proxy has no business carrying this traffic.
import { request as httpRequest } from "node:http";
import { TOKEN_HEADER, type Health } from "./handler.ts";
import { readState, removeMalformedState, removeState, type DaemonState } from "./state.ts";

const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

export const HEALTH_TIMEOUT_MS = 1000;

/** Where a caller's background process lives: its fingerprint, the state file for it, and the build the caller runs. */
export interface DaemonTarget {
  fingerprint: string;
  path: string;
  build: string;
}

/**
 * What one request came to.
 * - `stale`: nothing listens there (connection refused) or the token is refused (401): the file is out of date.
 * - `timeout`: no answer in time.
 * - `failed`: anything else that is not a good answer: a 5xx, another status, a malformed or oversized body, a dropped connection.
 */
type Exchange = { type: "ok"; value: unknown } | { type: "stale" } | { type: "timeout" } | { type: "failed" };

/** One request to the loopback address. */
async function exchange(state: DaemonState, method: "GET" | "POST", path: string, body: unknown, timeoutMs: number): Promise<Exchange> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: Exchange): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish({ type: "timeout" }), timeoutMs);
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: state.port,
        method,
        path,
        agent: false,
        headers: {
          [TOKEN_HEADER]: state.token,
          ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) return finish({ type: "failed" });
          chunks.push(chunk);
        });
        response.on("end", () => {
          if (response.statusCode === 401) return finish({ type: "stale" });
          if (response.statusCode !== 200) return finish({ type: "failed" });
          try {
            finish({ type: "ok", value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown });
          } catch {
            finish({ type: "failed" });
          }
        });
        response.on("error", () => finish({ type: "failed" }));
      },
    );
    request.on("error", (error: NodeJS.ErrnoException) => finish({ type: error.code === "ECONNREFUSED" ? "stale" : "failed" }));
    request.end(payload);
  });
}

function isHealth(value: unknown): value is Health {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.pid === "number" && typeof v.build === "string" && typeof v.startedAt === "number" && typeof v.requests === "number" && (v.logLines === undefined || typeof v.logLines === "number");
}

/** The process's health when it answers with the token of this state file and is the process the file names. */
export async function readHealth(state: DaemonState, timeoutMs: number = HEALTH_TIMEOUT_MS): Promise<Health | null> {
  const answer = await exchange(state, "GET", "/health", undefined, timeoutMs);
  return answer.type === "ok" && isHealth(answer.value) && answer.value.pid === state.pid ? answer.value : null;
}

/** Asks the process to stop. True when it said so. */
export async function requestStop(state: DaemonState, timeoutMs: number = HEALTH_TIMEOUT_MS): Promise<boolean> {
  return (await exchange(state, "POST", "/stop", {}, timeoutMs)).type === "ok";
}

/** Waits until the state file no longer holds this token, or the time is up. */
export async function waitUntilGone(path: string, token: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (readState(path)?.token === token) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(25);
  }
  return true;
}

export interface AskOptions<T> {
  path: "/search" | "/read";
  body: unknown;
  /** The answer is trusted only when this accepts it. */
  accepts(value: unknown): value is T;
  timeoutMs: number;
}

/**
 * Sends one request to the live process for this target. Null means "answer it yourself": no process, a process
 * of another build (it is asked to stop), or any failure. What happens to the state file depends on the failure:
 * - refused connection or 401: the file is stale and is removed;
 * - timeout or any other failure: the process is asked for its health first. One that does not answer is dead and its
 *   file is removed. One that answers is alive and keeps its file, so it stays visible to `daemon status` and `daemon stop`
 *   and no second process is started beside it; after a timeout it is also asked to stop, as it did not serve in time.
 * A file is only ever removed if it is still the one that was read.
 */
export async function askDaemon<T>(target: DaemonTarget, options: AskOptions<T>): Promise<T | null> {
  const state = readState(target.path);
  if (state === null) {
    removeMalformedState(target.path); // a malformed file is as stale as a dead process; a missing one needs nothing
    return null;
  }
  if (state.build !== target.build) {
    if (!(await requestStop(state))) removeState(target.path, state);
    return null;
  }
  const answer = await exchange(state, "POST", options.path, options.body, options.timeoutMs);
  if (answer.type === "ok" && options.accepts(answer.value)) return answer.value;
  if (answer.type === "stale") {
    removeState(target.path, state);
  } else if ((await readHealth(state)) === null) {
    removeState(target.path, state);
  } else if (answer.type === "timeout") {
    await requestStop(state);
  }
  return null;
}
