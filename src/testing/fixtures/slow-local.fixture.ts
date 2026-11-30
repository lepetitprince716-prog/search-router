import { test } from "bun:test";

// A request to this machine that is answered about 2 s after it was sent, long after the last test has ended. A slow
// local answer is not a failure of the run, so the end of the run must wait for it.
test("fires a request to this machine that takes about 2 s and does not wait for it", () => {
  const slow = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async () => (await Bun.sleep(2000), new Response("late")) });
  void fetch(`http://127.0.0.1:${slow.port}/`).catch(() => {});
});
