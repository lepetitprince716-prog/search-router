import { expect, test } from "bun:test";

test("an innocent neighbour", () => {
  expect(1 + 1).toBe(2);
});

test("swallows the refused request", async () => {
  await fetch("https://example.com/swallowed").catch(() => {});
});
