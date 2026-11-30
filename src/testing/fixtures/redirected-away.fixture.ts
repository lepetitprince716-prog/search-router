import { test } from "bun:test";

test("swallows a redirect that took the request off the guarded address", async () => {
  using away = Bun.serve({ port: 0, hostname: "0.0.0.0", fetch: () => new Response("reached") });
  using local = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(null, { status: 302, headers: { location: `http://localhost.:${away.port}/` } }),
  });
  await fetch(`http://127.0.0.1:${local.port}/`).catch(() => {});
});
