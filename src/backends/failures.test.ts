// Fault injection over every adapter of the registry (search backends, page readers, decision providers), keyed and
// keyless: the network or the service fails in each way below, one way at a time. An adapter answers with an outcome of
// the SPEC's kind ("Types": timeouts, HTTP errors and malformed bodies become `failed`, 429 becomes `throttled` or
// `quota`), never throws and never hangs; a search whose first backend fails that way is answered by the next one.
import { describe, expect, spyOn, test } from "bun:test";
import { probeDecisionProvider } from "../decision/router.ts";
import { KEY_NAMES, type KeyName } from "../keys/names.ts";
import type { KeyStore } from "../keys/store.ts";
import { Ledger } from "../ledger/store.ts";
import type { Backend, Outcome } from "../outcome.ts";
import { defaultReaders, readWith } from "../read/read.ts";
import { execute } from "../route/execute.ts";
import { fake, REQUEST } from "../route/fakes.ts";
import { allBackends } from "./registry.ts";

const MODES = ["network-error", "hang", "http-500", "http-429", "http-401", "bad-json", "wrong-shape", "html", "oversized"] as const;
type Mode = (typeof MODES)[number];

/** What a search backend may answer under each failure: SPEC "Types". */
const ALLOWED: Record<Mode, readonly Outcome["type"][]> = {
  "network-error": ["failed"],
  hang: ["failed"],
  "http-500": ["failed"],
  "http-429": ["throttled", "quota"],
  "http-401": ["failed"],
  "bad-json": ["failed"],
  "wrong-shape": ["failed", "empty"],
  html: ["failed", "empty"],
  oversized: ["failed"],
};
/** A failure the service may recover from on its own is transient; one that needs a person (a key) is not. */
const TRANSIENT: Partial<Record<Mode, boolean>> = { "network-error": true, "http-500": true, "bad-json": true, oversized: true, "http-401": false };

const json = { "content-type": "application/json" };
function failing(mode: Mode): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    switch (mode) {
      case "network-error":
        throw new TypeError("fetch failed");
      case "hang":
        return new Promise<Response>((_, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) reject(signal.reason);
          signal?.addEventListener("abort", () => reject(signal.reason));
        });
      case "http-500":
        return new Response("upstream error", { status: 500 });
      case "http-429":
        return new Response('{"error":"too many requests"}', { status: 429, headers: { ...json, "retry-after": "30" } });
      case "http-401":
        return new Response('{"error":"unauthorized"}', { status: 401, headers: json });
      case "bad-json":
        return new Response('{"results": [', { status: 200, headers: json });
      case "wrong-shape":
        return new Response('{"unexpected": [1, "two", null]}', { status: 200, headers: json });
      case "html":
        return new Response("<!doctype html><title>Unavailable</title><p>Try again later</p>", { status: 200, headers: { "content-type": "text/html" } });
      case "oversized":
        return new Response("{}", { status: 200, headers: { ...json, "content-length": String(6 * 1024 * 1024) } });
    }
  }) as typeof fetch;
}

function keysWith(present: boolean): KeyStore {
  const get = (_name: KeyName) => (present ? "stand-in-key-0123456789" : undefined);
  return {
    get,
    status: (name) => ({ name, source: present ? "env" : "unset", length: present ? 22 : 0 }),
    statuses: () => KEY_NAMES.map((name) => ({ name, source: present ? "env" : "unset", length: present ? 22 : 0 })),
    path: "",
  };
}

/** Adapters capture `fetch` when they are built; build them while it fails, then put it back. */
function builtWith<T>(mode: Mode, build: () => T): T {
  const saved = globalThis.fetch;
  globalThis.fetch = failing(mode);
  try {
    return build();
  } finally {
    globalThis.fetch = saved;
  }
}

/** Resolves with the adapter's answer, or with the error it threw; a hang is cut by the test's own time limit. */
async function settle<T>(work: () => Promise<T>): Promise<{ value: T } | { thrown: unknown }> {
  try {
    return { value: await work() };
  } catch (error) {
    return { thrown: error };
  }
}

const CALL_MS = 300;

/** Asks for the page as text (`accept: text/plain`): whatever a 200 carries is the page to it. */
const TEXT_READERS = new Set(["jina"]);
const ODD_200: ReadonlySet<Mode> = new Set(["bad-json", "wrong-shape", "html"]);

describe.each([
  ["with every key", true],
  ["without keys", false],
] as const)("search backends %s", (_label, keyed) => {
  test.each(MODES.map((m) => [m]))("%s: an outcome of the SPEC's kind, never a throw", async (mode) => {
    spyOn(console, "error").mockImplementation(() => {});
    const backends = builtWith(mode, () => allBackends(keysWith(keyed))).filter((b) => b.enabled());
    expect(backends.length).toBeGreaterThan(5);
    const answers = await Promise.all(backends.map(async (b) => ({ id: b.id, answer: await settle(() => b.search({ ...REQUEST, query: "sqlite wal mode" }, AbortSignal.timeout(CALL_MS))) })));
    for (const { id, answer } of answers) {
      expect({ id, threw: "thrown" in answer ? String(answer.thrown) : null }).toEqual({ id, threw: null });
      const outcome = (answer as { value: Outcome }).value;
      expect({ id, type: outcome.type, allowed: ALLOWED[mode].includes(outcome.type) }).toEqual({ id, type: outcome.type, allowed: true });
      const transient = TRANSIENT[mode];
      if (transient !== undefined && outcome.type === "failed") expect({ id, transient: outcome.transient }).toEqual({ id, transient });
    }
  }, 15_000);

  test.each((["network-error", "http-500", "http-429", "bad-json", "hang"] as const).map((m) => [m]))(
    "%s in the first backend of a plan: the next one answers",
    async (mode) => {
      spyOn(console, "error").mockImplementation(() => {});
      const backends = builtWith(mode, () => allBackends(keysWith(keyed))).filter((b) => b.enabled());
      const results = await Promise.all(
        backends.map(async (first: Backend) => {
          const healthy = fake({ id: "healthy", family: "healthy", delayMs: 0 });
          const ledger = new Ledger(":memory:");
          try {
            const result = await execute({
              backends: [first, healthy],
              request: { ...REQUEST, query: "sqlite wal mode" },
              kind: "other",
              config: { hedgeMs: 10_000, callTimeoutMs: CALL_MS, deadlineMs: 5000 },
              ledger,
              snapshot: {},
              faults: new Map(),
            });
            return { id: first.id, winner: result.winner?.id ?? null, asked: result.attempts.map((a) => a.backend.id) };
          } finally {
            ledger.close();
          }
        }),
      );
      for (const r of results) expect(r).toEqual({ id: r.id, winner: "healthy", asked: [r.id, "healthy"] });
    },
    15_000,
  );
});

describe.each([
  ["with every key", true],
  ["without keys", false],
] as const)("page readers %s", (_label, keyed) => {
  test.each(MODES.map((m) => [m]))("%s: a failure is never a page and never a throw; together they say unreadable", async (mode) => {
    spyOn(console, "error").mockImplementation(() => {});
    const readers = builtWith(mode, () => defaultReaders(keysWith(keyed))).filter((r) => r.enabled?.() ?? true);
    expect(readers.length).toBeGreaterThan(0);
    const answers = await Promise.all(readers.map(async (r) => ({ id: r.id, answer: await settle(() => r.read("https://example.com/", AbortSignal.timeout(CALL_MS))) })));
    for (const { id, answer } of answers) {
      expect({ id, threw: "thrown" in answer ? String(answer.thrown) : null }).toEqual({ id, threw: null });
      // A JSON reader that gets an odd body, or any reader that gets an error, has no page.
      if (!(TEXT_READERS.has(id) && ODD_200.has(mode))) {
        expect({ id, type: (answer as { value: { type: string } }).value.type }).not.toEqual({ id, type: "page" });
      }
    }
    if (!ODD_200.has(mode)) {
      const ledger = new Ledger(":memory:");
      try {
        const response = await readWith("https://example.com/", undefined, { readers, ledger, faults: new Map(), config: { hedgeMs: null, callTimeoutMs: CALL_MS, deadlineMs: 5000 } });
        expect(response.verdict).toBe("unreadable");
        expect(response.asked.map((a) => a.backend).sort()).toEqual(readers.map((r) => r.id).sort());
      } finally {
        ledger.close();
      }
    }
  }, 15_000);
});

describe("decision providers", () => {
  test.each(MODES.map((m) => [m]))("%s: the key check says no answer, and never throws", async (mode) => {
    spyOn(console, "error").mockImplementation(() => {});
    for (const id of ["gemini", "jev", "openrouter"] as const) {
      const answer = await settle(() => probeDecisionProvider(id, keysWith(true), { fetchImpl: failing(mode), signal: AbortSignal.timeout(CALL_MS) }));
      expect({ id, threw: "thrown" in answer ? String(answer.thrown) : null }).toEqual({ id, threw: null });
      expect({ id, ok: (answer as { value: { ok: boolean } }).value.ok }).toEqual({ id, ok: false });
    }
  }, 15_000);
});
