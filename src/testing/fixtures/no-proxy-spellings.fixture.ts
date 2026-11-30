import { expect, test } from "bun:test";

// The parent test starts this process with NO_PROXY and/or no_proxy set, and lists in KEEP the entries that must
// survive. Only these two variables are read.
const LOOPBACK = ["127.0.0.1", "localhost", "::1", "[::1]"];
const entriesOf = (value: string | undefined) => (value ?? "").split(",");
const keep = (process.env.KEEP ?? "").split(",").filter((entry) => entry !== "");

for (const [spelling, read] of [
  ["NO_PROXY", () => process.env.NO_PROXY],
  ["no_proxy", () => process.env.no_proxy],
] as const) {
  test(`${spelling} holds the loopback names and every entry either spelling had`, () => {
    expect(entriesOf(read())).toEqual(expect.arrayContaining([...LOOPBACK, ...keep]));
  });
}

test("the two spellings hold the same value", () => {
  expect(process.env.NO_PROXY).toBe(process.env.no_proxy);
});
