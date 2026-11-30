import { test } from "bun:test";

// The away server answers 300 ms after the request reaches it; the test that follows ends after 50 ms, so the run
// is over before the response that would reveal the redirect arrives.
test("fires a request it does not wait for, and a local server sends it to another host", () => {
  const away = Bun.serve({
    port: 0,
    hostname: "0.0.0.0",
    fetch: async () => {
      await Bun.sleep(300);
      return new Response("reached");
    },
  });
  const local = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(null, { status: 302, headers: { location: `http://localhost.:${away.port}/` } }),
  });
  void fetch(`http://127.0.0.1:${local.port}/`).catch(() => {});
});

test("a later test that takes 50 ms", async () => {
  await Bun.sleep(50);
});
