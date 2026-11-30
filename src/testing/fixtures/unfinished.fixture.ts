import { test } from "bun:test";

test("leaves a request to this machine that is never answered", () => {
  const silent = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
  void fetch(`http://127.0.0.1:${silent.port}/`).catch(() => {});
});
