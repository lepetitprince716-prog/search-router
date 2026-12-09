import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { askDaemon, readHealth, requestStop, type AskOptions } from "./client.ts";
import { READ_RESPONSE, SEARCH_RESPONSE, tempHome } from "./fakes.ts";
import { TOKEN_HEADER } from "./handler.ts";
import { isReadResponse, isSearchResponse } from "./responses.ts";
import { createState, readState, statePath } from "./state.ts";

const FP = "0123456789ab";
const homes: { cleanup(): void }[] = [];
const servers: { stop(force?: boolean): Promise<void> }[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop(true);
  for (const h of homes.splice(0)) h.cleanup();
});

const SEARCH: AskOptions<typeof SEARCH_RESPONSE> = { path: "/search", body: { query: "q" }, accepts: isSearchResponse, timeoutMs: 400 };

/** A state file pointing at a fake process that answers with `fetch`. */
function setup(fetch: (req: Request) => Response | Promise<Response>, build = "b1") {
  const h = tempHome();
  homes.push(h);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  servers.push(server);
  const path = statePath(h.dir, FP);
  const state = { pid: 31, port: server.port as number, token: "tok", build, startedAt: 1 };
  createState(path, state);
  return { target: { fingerprint: FP, path, build: "b1" }, state, path };
}

const ok = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

describe("a good process", () => {
  test("gets the token in a header, answers, and keeps its state file", async () => {
    const seen: { token: string | null; method: string; path: string; body: unknown }[] = [];
    const { target, path } = setup(async (req) => {
      seen.push({ token: req.headers.get(TOKEN_HEADER), method: req.method, path: new URL(req.url).pathname, body: await req.json() });
      return ok(SEARCH_RESPONSE);
    });
    expect(await askDaemon(target, SEARCH)).toEqual(SEARCH_RESPONSE);
    expect(seen).toEqual([{ token: "tok", method: "POST", path: "/search", body: { query: "q" } }]);
    expect(existsSync(path)).toBe(true);
  });

  test("/read answers are checked with the read shape", async () => {
    const { target } = setup(() => ok(READ_RESPONSE));
    expect(await askDaemon(target, { path: "/read", body: { url: "https://e.com/" }, accepts: isReadResponse, timeoutMs: 400 })).toEqual(READ_RESPONSE);
  });
});

describe("falls back and removes the stale state file", () => {
  test("no state file: nothing to remove, answer in-process", async () => {
    const h = tempHome();
    homes.push(h);
    expect(await askDaemon({ fingerprint: FP, path: statePath(h.dir, FP), build: "b1" }, SEARCH)).toBeNull();
  });

  test("a malformed state file", async () => {
    const h = tempHome();
    homes.push(h);
    const path = statePath(h.dir, FP);
    writeFileSync(path, "{nope");
    expect(await askDaemon({ fingerprint: FP, path, build: "b1" }, SEARCH)).toBeNull();
    expect(existsSync(path)).toBe(false);
  });

  test("connection refused", async () => {
    const { target, path, state } = setup(() => ok(SEARCH_RESPONSE));
    await servers.pop()!.stop(true);
    expect(state.port).toBeGreaterThan(0);
    expect(await askDaemon(target, SEARCH)).toBeNull();
    expect(existsSync(path)).toBe(false);
  });

  test("401", async () => {
    const { target, path } = setup(() => new Response("{}", { status: 401 }));
    expect(await askDaemon(target, SEARCH)).toBeNull();
    expect(existsSync(path)).toBe(false);
  });

  test("a malformed answer: not JSON, wrong shape, or a half-formed response", async () => {
    for (const body of ["not json", "[]", "null", JSON.stringify({ verdict: "answered" }), JSON.stringify({ ...SEARCH_RESPONSE, hits: [{ title: 1 }] })]) {
      const { target, path } = setup(() => new Response(body, { headers: { "content-type": "application/json" } }));
      expect(await askDaemon(target, SEARCH)).toBeNull();
      expect(existsSync(path)).toBe(false);
    }
  });

  test("the file of a newer process is not removed by a failure against an older one", async () => {
    const { target, path } = setup(() => new Response("{}", { status: 401 }));
    // While the request is out, another process takes the file over.
    const pending = askDaemon(target, SEARCH);
    unlinkSync(path);
    createState(path, { pid: 2, port: 3, token: "newer", build: "b1", startedAt: 4 });
    expect(await pending).toBeNull();
    expect(readState(path)?.token).toBe("newer");
  });
});

const HEALTH = { pid: 31, build: "b1", startedAt: 1, requests: 0 };

/** A process that answers `/health` and `/stop` and handles `/search` with `search`. Records every path it was asked for. */
function liveProcess(search: () => Response | Promise<Response>) {
  const calls: string[] = [];
  const made = setup((req) => {
    const pathname = new URL(req.url).pathname;
    calls.push(pathname);
    if (pathname === "/health") return ok(HEALTH);
    if (pathname === "/stop") return ok({ stopping: true });
    return search();
  });
  return { ...made, calls };
}

describe("daemon answer size limit", () => {
  test.each([0, 1])("valid JSON at 8 MiB plus %i bytes", async (extraBytes) => {
    const envelope = JSON.stringify({ ...SEARCH_RESPONSE, padding: "" });
    const paddingBytes = 8 * 1024 * 1024 + extraBytes - Buffer.byteLength(envelope);
    // Multibyte padding distinguishes a byte limit from a string-length limit.
    const padding = "é".repeat(Math.floor(paddingBytes / 2)) + "x".repeat(paddingBytes % 2);
    const body = `${envelope.slice(0, -2)}${padding}"}`;
    expect(Buffer.byteLength(body)).toBe(8 * 1024 * 1024 + extraBytes);
    const { target, path, state, calls } = liveProcess(() => new Response(body));
    const answer = await askDaemon(target, { ...SEARCH, timeoutMs: 3000 });
    expect(answer?.verdict ?? null).toBe(extraBytes === 0 ? SEARCH_RESPONSE.verdict : null);
    expect(calls).toEqual(extraBytes === 0 ? ["/search"] : ["/search", "/health"]);
    expect(readState(path)).toEqual(state);
  });
});

describe("a live process that fails to answer is not orphaned", () => {
  test("timeout: it answers its health check, so it is asked to stop and its file is left to it", async () => {
    const { target, path, state, calls } = liveProcess(async () => {
      await Bun.sleep(1000);
      return ok(SEARCH_RESPONSE);
    });
    const started = Date.now();
    expect(await askDaemon(target, { ...SEARCH, timeoutMs: 100 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(800);
    expect(calls).toEqual(["/search", "/health", "/stop"]);
    expect(readState(path)).toEqual(state);
  });

  test("timeout: a process that does not answer its health check either is dead, and its file is removed", async () => {
    const { target, path } = setup(async () => {
      await Bun.sleep(3000);
      return ok(SEARCH_RESPONSE);
    });
    expect(await askDaemon(target, { ...SEARCH, timeoutMs: 100 })).toBeNull();
    expect(existsSync(path)).toBe(false);
  });

  test("a server error: it answers its health check, so it is kept, and not asked to stop", async () => {
    const { target, path, state, calls } = liveProcess(() => new Response("{}", { status: 500 }));
    expect(await askDaemon(target, SEARCH)).toBeNull();
    expect(calls).toEqual(["/search", "/health"]);
    expect(readState(path)).toEqual(state);
  });

  test("a server error from a process whose health check fails too: its file is removed", async () => {
    const { target, path } = setup(() => new Response("{}", { status: 500 }));
    expect(await askDaemon(target, SEARCH)).toBeNull();
    expect(existsSync(path)).toBe(false);
  });

  test("an answer of the wrong shape from a live process: it is kept", async () => {
    const { target, path, state, calls } = liveProcess(() => ok({ verdict: "answered" }));
    expect(await askDaemon(target, SEARCH)).toBeNull();
    expect(calls).toEqual(["/search", "/health"]);
    expect(readState(path)).toEqual(state);
  });

  test("a health answer from a process that is not the one the file names does not count", async () => {
    const { target, path } = setup((req) => (new URL(req.url).pathname === "/health" ? ok({ ...HEALTH, pid: 99 }) : new Response("{}", { status: 500 })));
    expect(await askDaemon(target, SEARCH)).toBeNull();
    expect(existsSync(path)).toBe(false);
  });

  test("the file of a newer process is not removed when the old one turns out dead", async () => {
    const { target, path } = setup(async () => {
      await Bun.sleep(3000);
      return ok(SEARCH_RESPONSE);
    });
    const pending = askDaemon(target, { ...SEARCH, timeoutMs: 100 });
    await Bun.sleep(150); // the health check is now waiting; a newer process takes the file over
    unlinkSync(path);
    createState(path, { pid: 2, port: 3, token: "newer", build: "b1", startedAt: 4 });
    expect(await pending).toBeNull();
    expect(readState(path)?.token).toBe("newer");
  });
});

describe("another build", () => {
  test("the process is asked to stop, the caller answers itself", async () => {
    const calls: string[] = [];
    const { target } = setup((req) => {
      calls.push(new URL(req.url).pathname);
      return ok({ stopping: true });
    }, "old-build");
    expect(await askDaemon(target, SEARCH)).toBeNull();
    expect(calls).toEqual(["/stop"]);
  });

  test("one that does not answer the stop request leaves a stale file that is removed", async () => {
    const { target, path } = setup(() => ok({}), "old-build");
    await servers.pop()!.stop(true);
    expect(await askDaemon(target, SEARCH)).toBeNull();
    expect(existsSync(path)).toBe(false);
  });
});

describe("health and stop", () => {
  test("health must come from the process the file names", async () => {
    const { state } = setup(() => ok({ pid: 31, build: "b1", startedAt: 1, requests: 2 }));
    expect(await readHealth(state)).toEqual({ pid: 31, build: "b1", startedAt: 1, requests: 2 });
    expect(await readHealth({ ...state, pid: 99 })).toBeNull();
  });

  test("the log line count is optional (a process older than the log) but must be a number when present", async () => {
    const newer = setup(() => ok({ pid: 31, build: "b1", startedAt: 1, requests: 2, logLines: 4 }));
    expect(await readHealth(newer.state)).toEqual({ pid: 31, build: "b1", startedAt: 1, requests: 2, logLines: 4 });
    const bad = setup(() => ok({ pid: 31, build: "b1", startedAt: 1, requests: 2, logLines: "4" }));
    expect(await readHealth(bad.state)).toBeNull();
  });

  test("a bad health body, a refusal and a closed port all read as not running", async () => {
    const bad = setup(() => ok({ pid: "x" }));
    expect(await readHealth(bad.state)).toBeNull();
    const refused = setup(() => new Response("{}", { status: 401 }));
    expect(await readHealth(refused.state)).toBeNull();
    expect(await requestStop(refused.state)).toBe(false);
    const gone = setup(() => ok({}));
    await servers.pop()!.stop(true);
    expect(await requestStop(gone.state, 200)).toBe(false);
  });
});
