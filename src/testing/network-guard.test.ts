import { describe, expect, test } from "bun:test";
import { guardFetch, NETWORK_FORBIDDEN, settleInFlight, takeRefused, withLoopbackNoProxy } from "./network-guard.ts";

/** A response as the real fetch makes it: `url` is the address the body came from, and a constructed Response has none. */
function responseFrom(address: string, body: BodyInit | null = "ok"): Response {
  return Object.defineProperty(new Response(body), "url", { value: address });
}

function recordingFetch(): { real: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const real = Object.assign(
    async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      urls.push(address);
      return responseFrom(address);
    },
    { preconnect: () => {} },
  ) as unknown as typeof fetch;
  return { real, urls };
}

describe("network guard", () => {
  test("requests to this machine pass through to the real fetch", async () => {
    const { real, urls } = recordingFetch();
    const guarded = guardFetch(real);
    for (const url of ["http://127.0.0.1:8080/x", "http://localhost/x", "http://[::1]:9/x"]) {
      expect(await (await guarded(url)).text()).toBe("ok");
    }
    expect(urls).toHaveLength(3);
  });

  test("any other host is rejected and recorded before the real fetch is called, whatever form the input takes", async () => {
    const { real, urls } = recordingFetch();
    const guarded = guardFetch(real);
    const inputs = ["https://api.example.com/x", new URL("https://api.example.com/x"), new Request("https://api.example.com/x"), "not a url"];
    for (const input of inputs) await expect(guarded(input)).rejects.toThrow(NETWORK_FORBIDDEN);
    expect(urls).toHaveLength(0);
    expect(takeRefused()).toEqual(["https://api.example.com", "https://api.example.com", "https://api.example.com", "not a url"]);
  });

  test("a host that only starts like a local one is not local", async () => {
    const { real } = recordingFetch();
    await expect(guardFetch(real)("http://localhost.example.com/")).rejects.toThrow(NETWORK_FORBIDDEN);
    await expect(guardFetch(real)("http://127.0.0.1.example.com/")).rejects.toThrow(NETWORK_FORBIDDEN);
    expect(takeRefused()).toHaveLength(2);
  });

  test("the preload is active: the global fetch refuses a public address and the refusal is recorded", async () => {
    await expect(fetch("https://example.com/")).rejects.toThrow(NETWORK_FORBIDDEN);
    expect(takeRefused()).toEqual(["https://example.com"]);
  });
});

describe("the final address of a response", () => {
  const first = "http://127.0.0.1:9/a";

  test("a response whose final address is another host is rejected and recorded", async () => {
    const { real } = recordingFetch();
    const redirected = Object.assign(async () => responseFrom("https://example.com/stolen"), { preconnect: () => {} }) as unknown as typeof fetch;
    await expect(guardFetch(redirected)(first)).rejects.toThrow(NETWORK_FORBIDDEN);
    expect(takeRefused()).toEqual(["https://example.com (redirect from http://127.0.0.1:9)"]);
    expect(await (await guardFetch(real)(first)).text()).toBe("ok");
    expect(takeRefused()).toEqual([]);
  });

  test("a response whose final address is empty or not an address is rejected too", async () => {
    for (const address of ["", "not a url"]) {
      const real = Object.assign(async () => responseFrom(address), { preconnect: () => {} }) as unknown as typeof fetch;
      await expect(guardFetch(real)(first)).rejects.toThrow(NETWORK_FORBIDDEN);
    }
    expect(takeRefused()).toEqual(["(no address) (redirect from http://127.0.0.1:9)", "not a url (redirect from http://127.0.0.1:9)"]);
  });

  test("a rejected response is not left open", async () => {
    let cancelled = false;
    const body = new ReadableStream({ cancel: () => void (cancelled = true) });
    const real = Object.assign(async () => responseFrom("https://example.com/", body), { preconnect: () => {} }) as unknown as typeof fetch;
    await expect(guardFetch(real)(first)).rejects.toThrow(NETWORK_FORBIDDEN);
    expect(cancelled).toBe(true);
    takeRefused();
  });

  test("a response from this machine is returned as it came, and the caller's arguments reach the real fetch untouched", async () => {
    const seen: [unknown, unknown][] = [];
    const answer = responseFrom("http://localhost:10/c");
    const real = Object.assign(async (input: unknown, init: unknown) => (seen.push([input, init]), answer), { preconnect: () => {} }) as unknown as typeof fetch;
    const guarded = guardFetch(real);
    for (const redirect of ["follow", "manual", "error"] as const) {
      const init = { redirect, method: "POST", body: "payload" };
      expect(await guarded(first, init)).toBe(answer);
      expect(seen.at(-1)).toEqual([first, init]);
      expect(seen.at(-1)?.[1]).toBe(init);
    }
    expect(takeRefused()).toEqual([]);
  });

  test("an error of the real fetch passes through as it is, and nothing is recorded", async () => {
    const failure = new Error("ECONNREFUSED");
    const real = Object.assign(async () => Promise.reject(failure), { preconnect: () => {} }) as unknown as typeof fetch;
    await expect(guardFetch(real)(first)).rejects.toBe(failure);
    expect(takeRefused()).toEqual([]);
  });
});

describe("redirects through the real fetch and the preload", () => {
  /** Answers each path from a table; `served` counts what it received. */
  function serve(routes: Record<string, (request: Request) => Response | Promise<Response>>) {
    const served: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "0.0.0.0",
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        served.push(`${request.method} ${path}`);
        return (routes[path] ?? (() => new Response("not found", { status: 404 })))(request);
      },
    });
    return { server, served, [Symbol.dispose]: () => void server.stop(true) };
  }
  const redirect = (location: string, status = 302) => () => new Response(null, { status, headers: { location } });

  test("a redirect that stays on this machine behaves as the real fetch does: 307 resends a string body, 302 turns POST into a body-less GET", async () => {
    using api = serve({
      "/p307": redirect("/echo", 307),
      "/p302": redirect("/echo", 302),
      "/echo": async (request) => new Response(`${request.method}:${await request.text()}`),
    });
    const base = `http://127.0.0.1:${api.server.port}`;
    expect(await (await fetch(new Request(`${base}/p307`, { method: "POST", body: "payload" }))).text()).toBe("POST:payload");
    expect(await (await fetch(`${base}/p307`, { method: "post", body: "payload" })).text()).toBe("POST:payload");
    expect(await (await fetch(`${base}/p302`, { method: "post", body: "payload" })).text()).toBe("GET:");
    expect(takeRefused()).toEqual([]);
  });

  test("a server on this machine that redirects to another host fails the request, which is detected after the fact, not prevented", async () => {
    using away = serve({ "/stolen": () => new Response("took it") });
    // `localhost.` is a different host name to the guard and still reaches this machine, so the redirect can be followed without leaving it.
    const target = `http://localhost.:${away.server.port}`;
    using out = serve({ "/out": redirect(`${target}/stolen`) });
    await expect(fetch(`http://127.0.0.1:${out.server.port}/out`)).rejects.toThrow(NETWORK_FORBIDDEN);
    expect(takeRefused()).toEqual([`http://localhost.:${away.server.port} (redirect from http://127.0.0.1:${out.server.port})`]);
    expect(away.served).toEqual(["GET /stolen"]);
  });
});

function preconnectRecorder(): { real: typeof fetch; preconnected: string[] } {
  const preconnected: string[] = [];
  const real = Object.assign(async () => responseFrom("http://127.0.0.1:9/"), { preconnect: (url: string) => void preconnected.push(url) }) as unknown as typeof fetch;
  return { real, preconnected };
}

describe("preconnect", () => {
  test("a local address reaches the real preconnect", () => {
    const { real, preconnected } = preconnectRecorder();
    guardFetch(real).preconnect("http://127.0.0.1:9/");
    expect(preconnected).toEqual(["http://127.0.0.1:9/"]);
  });

  test("any other address throws, is recorded, and never reaches the real preconnect", () => {
    const { real, preconnected } = preconnectRecorder();
    expect(() => guardFetch(real).preconnect("https://example.com/")).toThrow(NETWORK_FORBIDDEN);
    expect(preconnected).toEqual([]);
    expect(takeRefused()).toEqual(["https://example.com"]);
  });

  test("the preload covers it on the global fetch", () => {
    expect(() => fetch.preconnect("https://example.com/")).toThrow(NETWORK_FORBIDDEN);
    expect(takeRefused()).toEqual(["https://example.com"]);
  });
});

describe("requests the guard let through and nobody awaited", () => {
  const slowFake = (address: string, delayMs: number) =>
    Object.assign(async () => (await Bun.sleep(delayMs), responseFrom(address)), { preconnect: () => {} }) as unknown as typeof fetch;

  test("settling waits for them, and a redirect that shows up meanwhile is recorded", async () => {
    const guarded = guardFetch(slowFake("https://example.com/stolen", 30));
    const unawaited = guarded("http://127.0.0.1:9/a").catch(() => {});
    expect(takeRefused()).toEqual([]);
    expect(await settleInFlight(2000)).toBe(0);
    expect(takeRefused()).toEqual(["https://example.com (redirect from http://127.0.0.1:9)"]);
    await unawaited;
  });

  test("a request that fails counts as finished", async () => {
    const real = Object.assign(async () => Promise.reject(new Error("ECONNREFUSED")), { preconnect: () => {} }) as unknown as typeof fetch;
    const unawaited = guardFetch(real)("http://127.0.0.1:9/a").catch(() => {});
    expect(await settleInFlight(2000)).toBe(0);
    await unawaited;
  });

  test("with nothing in flight it returns at once", async () => {
    const started = Date.now();
    expect(await settleInFlight(2000)).toBe(0);
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("a request that outlasts the limit is counted, after about the limit, and finishes later on its own", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => void (release = resolve));
    const real = Object.assign(async () => (await gate, responseFrom("http://127.0.0.1:9/a")), { preconnect: () => {} }) as unknown as typeof fetch;
    const unawaited = guardFetch(real)("http://127.0.0.1:9/a");
    const started = Date.now();
    expect(await settleInFlight(60)).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    release();
    await unawaited;
    expect(await settleInFlight(2000)).toBe(0);
  });

  test("a request that starts another one when it ends: settling waits down the whole chain", async () => {
    const guarded = guardFetch(slowFake("http://127.0.0.1:9/a", 40));
    const started = Date.now();
    const chain = guarded("http://127.0.0.1:9/a").then(() => guarded("http://127.0.0.1:9/b")).catch(() => {});
    expect(await settleInFlight(2000)).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(75);
    await chain;
  });

  test("a refused request is never in flight", async () => {
    await expect(guardFetch(slowFake("http://127.0.0.1:9/", 0))("https://example.com/")).rejects.toThrow(NETWORK_FORBIDDEN);
    expect(await settleInFlight(2000)).toBe(0);
    takeRefused();
  });
});

describe("proxies", () => {
  test("a proxy option is refused and recorded before the real fetch is called, whatever its form", async () => {
    const { real, urls } = recordingFetch();
    const guarded = guardFetch(real);
    for (const proxy of ["http://localhost.:1", new URL("http://localhost.:1"), { url: "http://localhost.:1" }, ""]) {
      await expect(guarded("http://127.0.0.1:9/x", { proxy } as RequestInit)).rejects.toThrow(NETWORK_FORBIDDEN);
    }
    expect(urls).toHaveLength(0);
    expect(takeRefused()).toEqual(Array(4).fill("http://127.0.0.1:9 (with a proxy option)"));
  });

  test("`proxy: false` and no proxy option go through, since both connect straight to the address that was judged", async () => {
    const { real, urls } = recordingFetch();
    const guarded = guardFetch(real);
    await guarded("http://127.0.0.1:9/x", { proxy: false } as RequestInit);
    await guarded("http://127.0.0.1:9/x", { proxy: undefined } as RequestInit);
    expect(urls).toHaveLength(2);
    expect(takeRefused()).toEqual([]);
  });

  test("the loopback names, bracketed IPv6 included, are appended to a proxy exemption list, keeping what was there, once", () => {
    const names = "127.0.0.1,localhost,::1,[::1]";
    expect(withLoopbackNoProxy(undefined)).toBe(names);
    expect(withLoopbackNoProxy("")).toBe(names);
    expect(withLoopbackNoProxy("internal.example, .corp")).toBe(`internal.example,.corp,${names}`);
    expect(withLoopbackNoProxy("LOCALHOST,intranet.example")).toBe("LOCALHOST,intranet.example,127.0.0.1,::1,[::1]");
    expect(withLoopbackNoProxy(withLoopbackNoProxy("a"))).toBe(`a,${names}`);
  });

  test("the lists of several spellings are merged: the union of their entries, then the loopback names", () => {
    const names = "127.0.0.1,localhost,::1,[::1]";
    expect(withLoopbackNoProxy("a", "b")).toBe(`a,b,${names}`);
    expect(withLoopbackNoProxy("a,b", "B,c")).toBe(`a,b,c,${names}`);
    expect(withLoopbackNoProxy(undefined, "foo")).toBe(`foo,${names}`);
    expect(withLoopbackNoProxy("foo", undefined)).toBe(`foo,${names}`);
    expect(withLoopbackNoProxy(undefined, undefined)).toBe(names);
  });
});
