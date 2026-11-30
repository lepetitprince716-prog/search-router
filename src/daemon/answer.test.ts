import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { answerWithDaemon, type AnswerPlan } from "./answer.ts";
import { type DaemonTarget } from "./client.ts";
import { SEARCH_RESPONSE, tempHome } from "./fakes.ts";
import { isSearchResponse } from "./responses.ts";
import { createState, statePath } from "./state.ts";
import { bypassReason } from "./target.ts";
import type { SearchResponse } from "../outcome.ts";

const FP = "0123456789ab";
const homes: { cleanup(): void }[] = [];
const servers: { stop(force?: boolean): Promise<void> }[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop(true);
  for (const h of homes.splice(0)) h.cleanup();
});

const DAEMON_ANSWER: SearchResponse = { ...SEARCH_RESPONSE, elapsedMs: 1 };
const LOCAL_ANSWER: SearchResponse = { ...SEARCH_RESPONSE, elapsedMs: 2 };

interface Trace {
  events: string[];
  printed: SearchResponse[];
}

function plan(target: DaemonTarget, trace: Trace, over: Partial<AnswerPlan<SearchResponse>> = {}): AnswerPlan<SearchResponse> {
  return {
    bypass: null,
    target,
    ask: { path: "/search", body: { query: "q" }, accepts: isSearchResponse, timeoutMs: 300 },
    async inProcess() {
      trace.events.push("in-process");
      return LOCAL_ANSWER;
    },
    print(response) {
      trace.events.push("print");
      trace.printed.push(response);
    },
    start: () => void trace.events.push("start"),
    ...over,
  };
}

function targetFor(fetch?: (req: Request) => Response): DaemonTarget {
  const h = tempHome();
  homes.push(h);
  const path = statePath(h.dir, FP);
  if (fetch !== undefined) {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
    servers.push(server);
    createState(path, { pid: 1, port: server.port as number, token: "t", build: "b1", startedAt: 1 });
  }
  return { fingerprint: FP, path, build: "b1" };
}

const trace = (): Trace => ({ events: [], printed: [] });

describe("answerWithDaemon", () => {
  test("a live process answers: nothing is computed in-process and no new process is started", async () => {
    const t = trace();
    await answerWithDaemon(plan(targetFor(() => Response.json(DAEMON_ANSWER)), t));
    expect(t.events).toEqual(["print"]);
    expect(t.printed).toEqual([DAEMON_ANSWER]);
  });

  test("no process: answers in-process, prints, and only then starts one for the next call", async () => {
    const t = trace();
    await answerWithDaemon(plan(targetFor(), t));
    expect(t.events).toEqual(["in-process", "print", "start"]);
    expect(t.printed).toEqual([LOCAL_ANSWER]);
  });

  test("a broken process: falls back, removes its file and starts a new one", async () => {
    for (const fetch of [() => new Response("{}", { status: 401 }), () => new Response("nonsense"), () => Response.json({ verdict: "answered" })]) {
      const t = trace();
      const target = targetFor(fetch);
      await answerWithDaemon(plan(target, t));
      expect(t.events).toEqual(["in-process", "print", "start"]);
      expect(t.printed).toEqual([LOCAL_ANSWER]);
      expect(existsSync(target.path)).toBe(false);
    }
  });

  test("a bypass uses no process, starts none, and leaves a live one alone", async () => {
    const t = trace();
    const target = targetFor(() => Response.json(DAEMON_ANSWER));
    await answerWithDaemon(plan(target, t, { bypass: "--no-daemon" }));
    expect(t.events).toEqual(["in-process", "print"]);
    expect(t.printed).toEqual([LOCAL_ANSWER]);
    expect(existsSync(target.path)).toBe(true);
  });

  test("an in-process failure is not hidden and starts nothing", async () => {
    const t = trace();
    const failing = plan(targetFor(), t, {
      async inProcess() {
        throw new Error("bad setting");
      },
    });
    await expect(answerWithDaemon(failing)).rejects.toThrow("bad setting");
    expect(t.events).toEqual([]);
  });
});

describe("bypassReason", () => {
  test("--no-daemon, SEARCH_ROUTER_DAEMON=off and SEARCH_ROUTER_FAULTS each bypass", () => {
    expect(bypassReason({}, false)).toBeNull();
    expect(bypassReason({ SEARCH_ROUTER_DAEMON: "on" }, false)).toBeNull();
    expect(bypassReason({ SEARCH_ROUTER_FAULTS: "" }, false)).toBeNull();
    expect(bypassReason({}, true)).toBe("--no-daemon");
    expect(bypassReason({ SEARCH_ROUTER_DAEMON: "off" }, false)).toBe("SEARCH_ROUTER_DAEMON=off");
    expect(bypassReason({ SEARCH_ROUTER_FAULTS: "you=quota" }, false)).toBe("SEARCH_ROUTER_FAULTS is set");
  });
});
