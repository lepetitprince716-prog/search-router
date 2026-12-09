import { describe, expect, spyOn, test } from "bun:test";
import { McpClient } from "../backends/mcp.ts";
import { json, stubFetch } from "../backends/stub.ts";
import { createKeyStore } from "../keys/store.ts";
import { Ledger } from "../ledger/store.ts";
import type { Budget, ReadOutcome } from "../outcome.ts";
import { DEFAULT_EXEC_CONFIG } from "../route/execute.ts";
import { parseFaults } from "../route/faults.ts";
import { createJinaReader } from "./jina.ts";
import { createParallelFetchReader } from "./parallel-fetch.ts";
import type { Reader } from "./reader.ts";
import { defaultReaders, readWith, type ReadDeps } from "./read.ts";

function reader(id: string, outcome: ReadOutcome | (() => Promise<ReadOutcome>), budget: Budget = { type: "unmetered" }): Reader & { calls: number } {
  const r = {
    id,
    budget,
    calls: 0,
    async read(): Promise<ReadOutcome> {
      r.calls++;
      return typeof outcome === "function" ? outcome() : outcome;
    },
  };
  return r;
}

const page = (backend: string, text = "hello"): ReadOutcome => ({ type: "page", page: { url: "https://e.com/", title: "T", text, backend } });

function deps(readers: Reader[], over: Partial<ReadDeps> = {}): ReadDeps & { ledger: Ledger } {
  return { readers, ledger: new Ledger(":memory:"), faults: new Map(), config: DEFAULT_EXEC_CONFIG, ...over } as ReadDeps & { ledger: Ledger };
}

const URL = "https://e.com/";

describe("readWith", () => {
  test("first page wins and later readers are not called", async () => {
    const a = reader("a", page("a"));
    const b = reader("b", page("b"));
    const d = deps([a, b]);
    const out = await readWith(URL, 100, d);
    expect(out).toMatchObject({ verdict: "read", page: { backend: "a", text: "hello" }, asked: [{ backend: "a", outcome: "page" }] });
    expect(b.calls).toBe(0);
    expect(d.ledger.summary(0)).toEqual([{ backend: "a", outcome: "hits", calls: 1, cost: 1 }]);
  });

  test("a failure falls through to the next reader and is recorded with its cooldown", async () => {
    const a = reader("a", { type: "throttled", retryAfterMs: 20_000, detail: "rate" });
    const b = reader("b", page("b"));
    const d = deps([a, b]);
    const out = await readWith(URL, 100, d);
    expect(out.verdict).toBe("read");
    expect(out.asked.map((x) => `${x.backend}:${x.outcome}`)).toEqual(["a:throttled", "b:page"]);
    expect(d.ledger.cooldown("a", Date.now())).toMatchObject({ reason: "throttled" });
  });

  test("a reader in cooldown is tried last, not skipped", async () => {
    const a = reader("a", page("a"));
    const b = reader("b", page("b"));
    const d = deps([a, b]);
    d.ledger.setCooldown({ backend: "a", untilTs: Date.now() + 60_000, reason: "throttled" });
    expect((await readWith(URL, 100, d)).page?.backend).toBe("b");
    const onlyCooling = deps([a]);
    onlyCooling.ledger.setCooldown({ backend: "a", untilTs: Date.now() + 60_000, reason: "quota" });
    expect((await readWith(URL, 100, onlyCooling)).verdict).toBe("read");
  });

  test("an expired reader cooldown does not change registry order", async () => {
    const end = Date.parse("2026-11-17T12:00:00Z");
    const d = deps([reader("a", page("a")), reader("b", page("b"))], { now: () => end });
    d.ledger.setCooldown({ backend: "a", untilTs: end, reason: "throttled" });
    expect((await readWith(URL, 100, d)).page?.backend).toBe("a");
  });

  test("all readers failing is unreadable, with each outcome listed", async () => {
    const d = deps([reader("a", { type: "quota", resumeAt: null, detail: "q" }), reader("b", { type: "failed", transient: false, detail: "x" })]);
    expect(await readWith(URL, 100, d)).toMatchObject({
      verdict: "unreadable",
      page: null,
      asked: [{ backend: "a", outcome: "quota" }, { backend: "b", outcome: "failed" }],
    });
  });

  test("text is cut to maxChars", async () => {
    const out = await readWith(URL, 10, deps([reader("a", page("a", "x".repeat(50)))]));
    expect(out.page!.text).toBe(`${"x".repeat(9)}…`);
    expect(out.page!.text.length).toBe(10);
  });

  test("a reader that throws or hangs becomes a transient failure", async () => {
    const thrower = reader("a", async () => {
      throw new Error("boom");
    });
    const hanger = reader("b", () => new Promise<ReadOutcome>(() => {}));
    const d = deps([thrower, hanger, reader("c", page("c"))], { config: { ...DEFAULT_EXEC_CONFIG, callTimeoutMs: 20 } });
    const out = await readWith(URL, 100, d);
    expect(out.asked.map((x) => `${x.backend}:${x.outcome}`)).toEqual(["a:failed", "b:failed", "c:page"]);
  });

  test("injected faults cost nothing and skip the call", async () => {
    const parsed = parseFaults("a=quota");
    if (!parsed.ok) throw new Error(parsed.error);
    const a = reader("a", page("a"));
    const d = deps([a, reader("b", page("b"))], { faults: parsed.faults });
    const out = await readWith(URL, 100, d);
    expect(a.calls).toBe(0);
    expect(out.asked.map((x) => `${x.backend}:${x.outcome}`)).toEqual(["a:quota", "b:page"]);
    expect(d.ledger.summary(0).find((r) => r.backend === "a")).toMatchObject({ outcome: "quota", cost: 0 });
  });

  test("a URL that is not http(s) is unreadable without any call", async () => {
    const a = reader("a", page("a"));
    expect(await readWith("file:///etc/hosts", 100, deps([a]))).toMatchObject({ verdict: "unreadable", asked: [] });
    expect(await readWith("nonsense", 100, deps([a]))).toMatchObject({ verdict: "unreadable", asked: [] });
    expect(a.calls).toBe(0);
  });
});

describe("a page that cannot be read is not the reader's fault", () => {
  const jinaNotFound = "Title: \n\nURL Source: https://e.com/gone\n\nWarning: Target URL returned error 404: Not Found\n\nMarkdown Content:\nNot found";

  test("a 404 page through the real jina reader writes no cooldown", async () => {
    const stub = stubFetch(() => new Response(jinaNotFound));
    const d = deps([createJinaReader(undefined, stub.fetchImpl)]);
    const out = await readWith("https://e.com/gone", 100, d);
    expect(out).toMatchObject({ verdict: "unreadable", asked: [{ backend: "jina", outcome: "rejected" }] });
    expect(d.ledger.cooldown("jina", Date.now())).toBeNull();
    expect(d.ledger.summary(0)).toEqual([{ backend: "jina", outcome: "rejected", calls: 1, cost: 1 }]);
  });

  test("a rejected reader falls through to the next one", async () => {
    const d = deps([reader("a", { type: "rejected", detail: "404" }), reader("b", page("b"))]);
    expect((await readWith(URL, 100, d)).page?.backend).toBe("b");
    expect(d.ledger.cooldown("a", Date.now())).toBeNull();
  });

  test("many dead pages in a row never put a reader on cooldown", async () => {
    const d = deps([reader("a", { type: "rejected", detail: "404" })]);
    for (let i = 0; i < 8; i++) await readWith(`https://e.com/gone-${i}`, 100, d);
    expect(d.ledger.cooldown("a", Date.now())).toBeNull();
  });

  test("a dead page ends the failure streak without starting a cooldown", async () => {
    const now = Date.parse("2026-11-17T12:00:00Z");
    const failed = { type: "failed", transient: true, detail: "timeout" } as const;
    const rejected = { type: "rejected", detail: "404" } as const;
    const d = deps([], { now: () => now });
    for (const outcome of [failed, failed, rejected, failed]) {
      await readWith(URL, 100, { ...d, readers: [reader("a", outcome)] });
    }
    expect(d.ledger.consecutiveFailures("a")).toBe(1);
    expect(d.ledger.cooldown("a", now)).toBeNull();
  });

  test("an injected empty fault is the same, not a one-hour cooldown", async () => {
    const parsed = parseFaults("a=empty");
    if (!parsed.ok) throw new Error(parsed.error);
    const d = deps([reader("a", page("a")), reader("b", page("b"))], { faults: parsed.faults });
    const out = await readWith(URL, 100, d);
    expect(out.asked.map((x) => `${x.backend}:${x.outcome}`)).toEqual(["a:rejected", "b:page"]);
    expect(d.ledger.cooldown("a", Date.now())).toBeNull();
  });
});

describe("a failing ledger does not cost the page", () => {
  test("record throwing: the page is still returned", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    const d = deps([reader("a", page("a"))]);
    d.ledger.record = () => {
      throw new Error("SQLITE_BUSY");
    };
    expect((await readWith(URL, 100, d)).verdict).toBe("read");
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe("readers built once", () => {
  const session = () =>
    stubFetch((request) => {
      const body = request.body as { id?: number; method: string };
      if (body.method === "initialize") return json({ id: body.id, result: {} }, { headers: { "mcp-session-id": "s" } });
      if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
      return json({ id: body.id, result: { structuredContent: { results: [{ title: "T", full_content: "x" }], errors: [] }, content: [] } });
    });
  const methods = (stub: ReturnType<typeof session>) => stub.calls.map((c) => (c.body as { method: string }).method);

  test("two reads through one parallel-fetch reader open one session", async () => {
    const stub = session();
    const d = deps([createParallelFetchReader(() => undefined, new McpClient({ url: "https://x.test", session: true, fetchImpl: stub.fetchImpl }))]);
    await readWith(URL, 100, d);
    await readWith(URL, 100, d);
    expect(methods(stub).filter((m) => m === "initialize")).toHaveLength(1);
  });

  test("the fetch reader can be warmed, and warming opens the session", async () => {
    const stub = session();
    await createParallelFetchReader(() => undefined, new McpClient({ url: "https://x.test", session: true, fetchImpl: stub.fetchImpl })).warm!();
    expect(methods(stub)).toEqual(["initialize", "notifications/initialized"]);
  });

  test("a reader that is not enabled is left out; an enabled one stays in the order", async () => {
    const off = { ...reader("off", page("off")), enabled: () => false };
    const on = { ...reader("on", page("on")), enabled: () => true };
    const a = reader("a", { type: "rejected", detail: "404" });
    const out = await readWith(URL, 100, deps([a, off, on]));
    expect(out.asked.map((x) => x.backend)).toEqual(["a", "on"]);
    expect(off.calls).toBe(0);
  });

  test("the default readers: jina, parallel-fetch, then tinyfish-fetch only with a key", () => {
    const store = (key: string | undefined) => createKeyStore({ env: (name) => (name === "TINYFISH_API_KEY" ? key : undefined), home: "/nonexistent/search-router-test" });
    expect(defaultReaders(store(undefined)).map((r) => r.id)).toEqual(["jina", "parallel-fetch", "tinyfish-fetch"]);
    expect(defaultReaders(store(undefined)).filter((r) => r.enabled?.() !== false).map((r) => r.id)).toEqual(["jina", "parallel-fetch"]);
    expect(defaultReaders(store("test-key-000")).filter((r) => r.enabled?.() !== false).map((r) => r.id)).toEqual(["jina", "parallel-fetch", "tinyfish-fetch"]);
  });

  test("a max length that is missing means the default", async () => {
    const long = page("a", "x".repeat(30_000));
    expect((await readWith(URL, undefined, deps([reader("a", long)]))).page!.text.length).toBe(20_000);
  });
});

describe("one look at the ledger per read", () => {
  test("each reader's cooldown is read once, however many readers fail before one answers", async () => {
    const d = deps([
      reader("a", { type: "failed", transient: true, detail: "x" }),
      reader("b", { type: "quota", resumeAt: null, detail: "q" }),
      reader("c", page("c")),
    ]);
    const cooldown = spyOn(d.ledger, "cooldown");
    const snapshot = spyOn(d.ledger, "snapshot");
    expect((await readWith(URL, 100, d)).verdict).toBe("read");
    expect(cooldown).toHaveBeenCalledTimes(3);
    expect(cooldown.mock.calls.map((c) => c[0]).sort()).toEqual(["a", "b", "c"]);
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  test("the order of a cooling reader is decided by that one look, not by a second one", async () => {
    const a = reader("a", page("a"));
    const b = reader("b", page("b"));
    const d = deps([a, b]);
    // `a` is in cooldown on the first look and would not be on any later one.
    let looks = 0;
    d.ledger.cooldown = (backend) => (backend === "a" && looks++ === 0 ? { backend, untilTs: Date.now() + 60_000, reason: "throttled" } : null);
    expect((await readWith(URL, 100, d)).page?.backend).toBe("b");
    expect(looks).toBe(1);
  });

  test("a ledger that cannot be read counts as no cooldown and no history: the readers are tried in registry order", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const d = deps([reader("a", page("a")), reader("b", page("b"))]);
      d.ledger.cooldown = () => {
        throw new Error("SQLITE_BUSY");
      };
      expect((await readWith(URL, 100, d)).page?.backend).toBe("a");
      expect(log.mock.calls.filter((c) => String(c[0]).includes("could not read state"))).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  });
});

describe("the order the readers are tried in", () => {
  function seed(d: { ledger: Ledger }, id: string, latencyMs: number, count = 3): void {
    for (let i = 0; i < count; i++) d.ledger.record({ ts: Date.now() - i, backend: id, outcome: "hits", latencyMs, cost: 1, queryHash: "h" });
  }
  const tried = (out: Awaited<ReturnType<typeof readWith>>) => out.asked.map((x) => x.backend);
  const fail = { type: "failed", transient: true, detail: "x" } as const;

  test("the lower recent latency first; a reader without samples counts as 1.5 s", async () => {
    const slow = reader("slow", fail);
    const fresh = reader("fresh", fail);
    const quick = reader("quick", fail);
    const d = deps([slow, fresh, quick]);
    seed(d, "slow", 2600);
    seed(d, "quick", 700);
    expect(tried(await readWith(URL, 100, d))).toEqual(["quick", "fresh", "slow"]);
  });

  test("latencies within a quarter second are the same speed: registry order decides", async () => {
    const d = deps([reader("a", fail), reader("b", fail)]);
    seed(d, "a", 1010);
    seed(d, "b", 960);
    expect(tried(await readWith(URL, 100, d))).toEqual(["a", "b"]);
  });

  test("a reader saving allowance goes behind the others, however fast it is", async () => {
    const daily = { type: "daily", limit: 100 } as const;
    const low = reader("low", fail, daily);
    const d = deps([low, reader("slow", fail)]);
    seed(d, "low", 300, 1);
    seed(d, "slow", 3000);
    d.ledger.record({ ts: Date.now(), backend: "low", outcome: "hits", latencyMs: 300, cost: 84, queryHash: "h" });
    expect(tried(await readWith(URL, 100, d))).toEqual(["slow", "low"]);
  });

  test("a reader in cooldown stays last however fast it is, and is still tried", async () => {
    const d = deps([reader("a", fail), reader("b", fail), reader("c", fail)]);
    seed(d, "a", 200);
    seed(d, "b", 3000);
    seed(d, "c", 900);
    d.ledger.setCooldown({ backend: "a", untilTs: Date.now() + 60_000, reason: "throttled" });
    expect(tried(await readWith(URL, 100, d))).toEqual(["c", "b", "a"]);
  });

  test("the same speed and budget keep the registry order", async () => {
    const d = deps([reader("a", fail), reader("b", fail), reader("c", fail)]);
    expect(tried(await readWith(URL, 100, d))).toEqual(["a", "b", "c"]);
  });
});

describe("a reader whose budget cannot be read", () => {
  test("the others keep their cooldown and spend: the one in cooldown and the one with its allowance used up are not tried before one that can answer", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const cool = reader("cool", page("cool"));
      const metered = reader("metered", page("metered"), { type: "monthly", limit: 10 });
      const good = reader("good", page("good"));
      const bad = reader("bad", page("bad"));
      Object.defineProperty(bad, "budget", {
        get() {
          throw new Error("boom");
        },
      });
      const d = deps([cool, metered, bad, good]);
      for (let i = 0; i < 10; i++) d.ledger.record({ ts: Date.now() - 1000, backend: "metered", outcome: "hits", latencyMs: 100, cost: 1, queryHash: "x" });
      d.ledger.setCooldown({ backend: "cool", untilTs: Date.now() + 3_600_000, reason: "quota" });
      const out = await readWith(URL, 100, d);
      expect(out.page?.backend).toBe("good");
      expect([cool.calls, metered.calls, good.calls]).toEqual([0, 0, 1]);
      expect(log.mock.calls.filter((c) => String(c[0]).includes("could not read state"))).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
  });

  test("hard daily budget is enforced and never exceeded on subsequent reads", async () => {
    const daily = reader("fetch-daily", page("fetch-daily"), { type: "daily", limit: 1 });
    const d = deps([daily]);
    expect((await readWith(URL, 100, d)).verdict).toBe("read");
    expect((await readWith(URL, 100, d)).verdict).toBe("unreadable");
    expect(daily.calls).toBe(1);
  });

  test("keyed parallel-fetch shares monthly spend and quota cooldown with parallel", async () => {
    const key = () => "test-parallel-key";
    const fetchReader = createParallelFetchReader(key);
    const ledger = new Ledger(":memory:");
    const now = Date.now();
    ledger.record({ ts: now - 1000, backend: "parallel", outcome: "hits", latencyMs: 50, cost: 5000, queryHash: "q" });
    expect(ledger.stateOf(fetchReader, now).spentInWindow).toBe(5000);
    expect((await readWith(URL, 100, { readers: [fetchReader], ledger, faults: new Map(), config: DEFAULT_EXEC_CONFIG, now: () => now })).verdict).toBe("unreadable");

    const ledger2 = new Ledger(":memory:");
    ledger2.setCooldown({ backend: "parallel", untilTs: now + 60_000, reason: "quota" });
    expect(ledger2.stateOf(fetchReader, now).cooldown).toMatchObject({ backend: "parallel", reason: "quota" });
    ledger.close();
    ledger2.close();
  });
});
