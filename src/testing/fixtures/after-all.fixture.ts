import { afterAll, test } from "bun:test";

test("passes on its own", () => {});

afterAll(async () => {
  await fetch("https://example.com/after-all").catch(() => {});
});
