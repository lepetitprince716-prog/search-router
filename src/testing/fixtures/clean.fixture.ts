import { expect, test } from "bun:test";

test("a request to this machine is allowed", async () => {
  using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe("ok");
});
