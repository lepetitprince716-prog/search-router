import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { NETWORK_FORBIDDEN } from "./network-guard.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

// The fixtures are named *.fixture.ts so that a normal `bun test` does not collect them; each run is a separate
// `bun test` process in the package root, so it loads the same bunfig preload as the real suite.
async function runFixture(name: string, env?: Record<string, string>): Promise<{ exitCode: number; output: string }> {
  const child = Bun.spawn([process.execPath, "test", `./src/testing/fixtures/${name}.fixture.ts`], {
    cwd: PACKAGE_ROOT,
    ...(env ? { env } : {}),
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, output: stdout + stderr };
}

describe("the preload hooks fail a run whose code swallowed a refused request", () => {
  test("control: a fixture that only talks to this machine passes", async () => {
    const run = await runFixture("clean");
    expect(run.output).toContain(" 1 pass");
    expect(run.exitCode).toBe(0);
  });

  test("afterEach: a test that swallows the refusal fails, and only that test", async () => {
    const run = await runFixture("swallowed");
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain(NETWORK_FORBIDDEN);
    expect(run.output).toContain("https://example.com");
    expect(run.output).toContain("The record is process-wide");
    expect(run.output).toContain("(fail) swallows the refused request");
    expect(run.output).not.toContain("(fail) an innocent neighbour");
  });

  test("afterAll: a callback of the last test that fires after its body ends fails the run", async () => {
    const run = await runFixture("late-callback");
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain("Blocked after the last test finished");
    expect(run.output).toContain("https://example.com");
  });

  test("afterAll: a request made inside an afterAll hook fails the run", async () => {
    const run = await runFixture("after-all");
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain("Blocked after the last test finished");
    expect(run.output).toContain("https://example.com");
  });

  test("a local server that redirects to another host fails the test even when the test swallows the error", async () => {
    const run = await runFixture("redirected-away");
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain(NETWORK_FORBIDDEN);
    expect(run.output).toContain("(redirect from http://127.0.0.1:");
    expect(run.output).toContain("(fail) swallows a redirect that took the request off the guarded address");
  });
});

describe("a request that is still running when the last test ends", () => {
  test("a request redirected to another host whose answer arrives after the last test fails the run", async () => {
    const run = await runFixture("late-redirect");
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain("Blocked after the last test finished");
    expect(run.output).toContain("(redirect from http://127.0.0.1:");
  });

  test("a request that never finishes fails the run once the wait is over, naming how many", async () => {
    const run = await runFixture("unfinished");
    expect(run.exitCode).not.toBe(0);
    expect(run.output).toContain("1 request(s) were still running when the run ended");
  }, 30_000);

  test("requests that start other requests are waited for down the whole chain, and the run stays green", async () => {
    const run = await runFixture("chained");
    expect(run.output).not.toContain("still running");
    expect(run.output).toContain(" 1 pass");
    expect(run.exitCode).toBe(0);
  });

  test("a request to this machine that takes about 2 s is waited for, not counted as unfinished", async () => {
    const run = await runFixture("slow-local");
    expect(run.output).not.toContain("still running");
    expect(run.output).toContain(" 1 pass");
    expect(run.exitCode).toBe(0);
  });
});

const hasIpv6Loopback = (() => {
  try {
    Bun.serve({ port: 0, hostname: "::1", fetch: () => new Response("") }).stop(true);
    return true;
  } catch {
    return false;
  }
})();

describe("proxies", () => {
  test("an environment proxy carries no request to this machine away, in any spelling of the machine", async () => {
    using proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("via proxy") });
    // Only these variables: the machine's own NO_PROXY would hide the problem. A proxy address in another spelling of
    // this machine keeps the proxy itself out of the guard's way.
    const proxyUrl = `http://localhost.:${proxy.port}`;
    const run = await runFixture("proxy-env", { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", HTTP_PROXY: proxyUrl, http_proxy: proxyUrl });
    expect(run.output).not.toContain("via proxy");
    expect(run.output).toContain(hasIpv6Loopback ? " 3 pass" : " 2 pass");
    expect(run.exitCode).toBe(0);
  });

  // What each spelling held at start must reach both spellings: a child process may read either one.
  const base = () => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" });
  const starts: Array<[string, Record<string, string>, string]> = [
    ["neither is set", {}, ""],
    ["only no_proxy is set", { no_proxy: "foo.example" }, "foo.example"],
    ["only NO_PROXY is set", { NO_PROXY: "bar.example" }, "bar.example"],
    ["both are set and differ", { NO_PROXY: "bar.example", no_proxy: "foo.example" }, "bar.example,foo.example"],
  ];
  for (const [title, start, keep] of starts) {
    test(`NO_PROXY and no_proxy end up equal, with the loopback names and everything either held: ${title}`, async () => {
      const run = await runFixture("no-proxy-spellings", { ...base(), ...start, KEEP: keep });
      expect(run.output).toContain(" 3 pass");
      expect(run.exitCode).toBe(0);
    });
  }
});
