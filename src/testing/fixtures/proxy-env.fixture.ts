import { expect, test } from "bun:test";

// The parent test sets HTTP_PROXY to a server that answers "via proxy"; a request to this machine must not use it,
// whichever way the machine is written.
const serveOn = (hostname: string) => {
  try {
    return Bun.serve({ port: 0, hostname, fetch: () => new Response("direct") });
  } catch {
    return null;
  }
};

const ipv6 = serveOn("::1");

test("a request to 127.0.0.1 goes straight to it although a proxy is configured", async () => {
  using target = serveOn("127.0.0.1")!;
  expect(await (await fetch(`http://127.0.0.1:${target.port}/`)).text()).toBe("direct");
});

test("a request to localhost goes straight to this machine although a proxy is configured", async () => {
  using target = serveOn("127.0.0.1")!;
  expect(await (await fetch(`http://localhost:${target.port}/`)).text()).toBe("direct");
});

// A machine without an IPv6 loopback cannot serve this one; the parent test expects one test less there.
test.skipIf(ipv6 === null)("a request to [::1] goes straight to it although a proxy is configured", async () => {
  expect(await (await fetch(`http://[::1]:${ipv6!.port}/`)).text()).toBe("direct");
});
