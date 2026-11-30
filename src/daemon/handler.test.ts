import { describe, expect, test } from "bun:test";
import { Ledger } from "../ledger/store.ts";
import type { ReadOutcome, SearchRequest } from "../outcome.ts";
import { readWith } from "../read/read.ts";
import type { Reader } from "../read/reader.ts";
import { DEFAULT_EXEC_CONFIG } from "../route/execute.ts";
import { fake } from "../route/fakes.ts";
import { search } from "../route/search.ts";
import type { Answerer } from "../runtime/runtime.ts";
import { stubAnswerer } from "./fakes.ts";
import { createHandler, TOKEN_HEADER, type Health } from "./handler.ts";

const TOKEN = "test-token-0123456789";

function handlerFor(answerer: Answerer, extra: { onStop?: () => void } = {}) {
  let inFlight = 0;
  const handle = createHandler({
    answerer,
    token: TOKEN,
    pid: 77,
    build: "b1",
    startedAt: 5,
    onRequest: () => {
      inFlight++;
      return () => void inFlight--;
    },
    onStop: extra.onStop ?? (() => {}),
  });
  return { handle, inFlight: () => inFlight };
}

const post = (path: string, body: unknown, token: string | null = TOKEN): Request =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: token === null ? {} : { [TOKEN_HEADER]: token },
  });

const REQUEST: SearchRequest = { query: "hedged requests", need: "quick", after: null, site: null, newName: null, maxResults: 8 };

describe("token", () => {
  test("a request without the token gets 401, on every path", async () => {
    const { handle } = handlerFor(stubAnswerer());
    for (const path of ["/search", "/read", "/stop", "/health", "/nothing"]) {
      const res = await handle(post(path, {}, null));
      expect(res.status).toBe(401);
    }
  });

  test("a wrong token gets 401 and does not reach the answerer", async () => {
    const stub = stubAnswerer();
    const { handle } = handlerFor(stub);
    expect((await handle(post("/search", REQUEST, "wrong"))).status).toBe(401);
    expect((await handle(post("/search", REQUEST, `${TOKEN}x`))).status).toBe(401);
    expect(stub.searched).toEqual([]);
  });

  test("the answer never contains the token", async () => {
    const { handle } = handlerFor(stubAnswerer());
    for (const req of [post("/search", REQUEST), post("/read", { url: "https://e.com/" }), post("/search", "{bad"), post("/nothing", {})]) {
      expect(await (await handle(req)).text()).not.toContain(TOKEN);
    }
  });
});

describe("answers are the in-process objects", () => {
  const readers: Reader[] = [
    {
      id: "jina",
      budget: { type: "unmetered" },
      async read(): Promise<ReadOutcome> {
        return { type: "page", page: { url: "https://e.com/", title: "T", text: "x".repeat(500), backend: "jina" } };
      },
    },
  ];
  const ledger = new Ledger(":memory:");
  const backends = [fake({ id: "you", specialties: ["other"] }), fake({ id: "parallel" })];
  const now = () => 1_000;
  const answerer: Answerer = {
    search: (request) => search(request, { backends, ledger, faults: new Map(), config: DEFAULT_EXEC_CONFIG, now }),
    read: (url, maxChars) => readWith(url, maxChars, { readers, ledger, faults: new Map(), config: DEFAULT_EXEC_CONFIG, now }),
  };

  test("/search with stub backends equals the same search run in-process", async () => {
    const { handle } = handlerFor(answerer);
    const viaHttp = (await (await handle(post("/search", REQUEST))).json()) as unknown;
    const direct = await answerer.search(REQUEST);
    expect(direct.hits.length).toBeGreaterThan(0);
    expect(viaHttp).toEqual(JSON.parse(JSON.stringify(direct)));
  });

  test("/read with a stub reader equals the same read run in-process, and maxChars is passed on", async () => {
    const { handle } = handlerFor(answerer);
    const viaHttp = (await (await handle(post("/read", { url: "https://e.com/", maxChars: 200 }))).json()) as unknown;
    const direct = await answerer.read("https://e.com/", 200);
    expect(direct.page?.text.length).toBeLessThanOrEqual(200);
    expect(direct.page?.text.length).toBeGreaterThan(10);
    expect(viaHttp).toEqual(JSON.parse(JSON.stringify(direct)));
  });

  test("the request body is parsed like a CLI request: fields are checked at the edge", async () => {
    const stub = stubAnswerer();
    const { handle } = handlerFor(stub);
    expect((await handle(post("/search", { ...REQUEST, query: "  padded  ", site: "WWW.Example.com" }))).status).toBe(200);
    expect(stub.searched[0]).toMatchObject({ query: "padded", site: "example.com" });
    for (const bad of [{ ...REQUEST, query: "" }, { ...REQUEST, maxResults: 99 }, { ...REQUEST, need: "slow" }, "[]", "{bad"]) {
      expect((await handle(post("/search", bad))).status).toBe(400);
    }
    for (const bad of [{ url: "ftp://e.com/" }, { url: 5 }, { url: "https://e.com/", maxChars: 0 }, { url: "https://e.com/", maxChars: "900" }]) {
      expect((await handle(post("/read", bad))).status).toBe(400);
    }
    expect(stub.searched.length).toBe(1);
    expect(stub.read_).toEqual([]);
  });

  test("noCache reaches the answerer for both paths, false when absent; any other type is refused", async () => {
    const stub = stubAnswerer();
    const { handle } = handlerFor(stub);
    expect((await handle(post("/search", { ...REQUEST, noCache: true }))).status).toBe(200);
    expect((await handle(post("/search", REQUEST))).status).toBe(200);
    expect((await handle(post("/read", { url: "https://e.com/", noCache: true }))).status).toBe(200);
    expect(stub.options).toEqual([{ noCache: true }, { noCache: false }, { noCache: true }]);
    expect((await handle(post("/search", { ...REQUEST, noCache: "yes" }))).status).toBe(400);
    expect((await handle(post("/read", { url: "https://e.com/", noCache: 1 }))).status).toBe(400);
    expect(stub.options).toHaveLength(3);
  });
});

describe("endpoints", () => {
  test("/health reports pid, build, start time and the requests served", async () => {
    const { handle } = handlerFor(stubAnswerer());
    const get = () => handle(new Request("http://127.0.0.1/health", { headers: { [TOKEN_HEADER]: TOKEN } }));
    expect(await (await get()).json()).toEqual({ pid: 77, build: "b1", startedAt: 5, requests: 0 } satisfies Health);
    await handle(post("/search", REQUEST));
    await handle(post("/read", { url: "https://e.com/" }));
    await handle(post("/search", "{bad"));
    expect(((await (await get()).json()) as Health).requests).toBe(3);
  });

  test("/stop answers first, then calls onStop; a wrong verb or path is refused", async () => {
    let stops = 0;
    const { handle } = handlerFor(stubAnswerer(), { onStop: () => void stops++ });
    expect(await (await handle(post("/stop", {}))).json()).toEqual({ stopping: true });
    expect(stops).toBe(1);
    expect((await handle(new Request("http://127.0.0.1/search", { headers: { [TOKEN_HEADER]: TOKEN } }))).status).toBe(405);
    expect((await handle(post("/health", {}))).status).toBe(405);
    expect((await handle(post("/nothing", {}))).status).toBe(404);
    expect(stops).toBe(1);
  });

  test("an answerer that throws gives a 500 with a short message and still ends the request", async () => {
    const { handle, inFlight } = handlerFor(
      stubAnswerer({
        async search() {
          throw new Error("boom");
        },
      }),
    );
    const res = await handle(post("/search", REQUEST));
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain("boom");
    expect(inFlight()).toBe(0);
  });
});
