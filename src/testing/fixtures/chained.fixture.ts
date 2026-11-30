import { test } from "bun:test";

// A request to this machine whose continuation fires a second one; the test awaits neither, and each answer takes 300 ms.
test("fires a request that fires another one", () => {
  const slow = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async () => (await Bun.sleep(300), new Response("ok")) });
  void fetch(`http://127.0.0.1:${slow.port}/`)
    .then(() => fetch(`http://127.0.0.1:${slow.port}/`))
    .catch(() => {});
});
