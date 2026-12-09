// The other process of the two-writer tests (store.concurrency.test.ts). It waits for a start moment shared with its
// twin, then either writes calls and cooldowns one at a time, or opens the file; it prints what landed as JSON.
// <parity> is also the writer's twin number, 0 or 1.
//   write <path> <name> <count> <startAt> <parity>
//   open <path> <startAt>
import { existsSync, writeFileSync } from "node:fs";
import { Ledger } from "./store.ts";

const [mode, path, ...rest] = process.argv.slice(2);
const codeOf = (error: unknown): string => (error instanceof Error && "code" in error ? String(error.code) : String(error).slice(0, 120));
const waitFor = async (startAt: number) => {
  while (Date.now() < startAt) await Bun.sleep(1);
};
/** A process slow to start can miss the shared moment: each writer also leaves a marker and waits for its twin's. */
const meetTwin = async (path: string, twin: number) => {
  writeFileSync(`${path}.ready-${twin}`, "");
  while (!existsSync(`${path}.ready-${1 - twin}`)) await Bun.sleep(1);
};

if (mode === "write" && path !== undefined) {
  const [name = "", countText = "0", startText = "0", parityText = "0"] = rest;
  const count = Number(countText);
  const parity = Number(parityText);
  const ledger = new Ledger(path);
  const landed = { calls: [] as number[], cooldowns: [] as number[], errors: [] as string[] };
  await waitFor(Number(startText));
  await meetTwin(path, parity);
  for (let i = 0; i < count; i++) {
    try {
      ledger.record({ ts: 1_000 + i, backend: name, outcome: "hits", latencyMs: i, cost: 1, queryHash: `${name}-${i}` });
      landed.calls.push(i);
    } catch (error) {
      landed.errors.push(codeOf(error));
    }
    // Cooldown ends are even for one writer and odd for the other, so the longest end has a single writer. They come in
    // a scrambled order (7919 is a prime above count: i * 7919 mod count visits every value once), so the longest is
    // not the last one written.
    const untilTs = 2 * ((i * 7919) % count) + parity;
    try {
      ledger.setCooldown({ backend: "shared", untilTs, reason: `${name}-${untilTs}` });
      landed.cooldowns.push(untilTs);
    } catch (error) {
      landed.errors.push(codeOf(error));
    }
    // Without a pause one writer can keep the lock for nearly all of its rows while the other waits (two switches in
    // 300 rows each on a two-CPU Linux machine): a millisecond between rows makes them take turns.
    await Bun.sleep(1);
  }
  ledger.close();
  console.log(JSON.stringify(landed));
} else if (mode === "open" && path !== undefined) {
  await waitFor(Number(rest[0] ?? "0"));
  try {
    new Ledger(path).close();
    console.log(JSON.stringify({ ok: true }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: codeOf(error) + " " + String(error).slice(0, 160) }));
  }
} else {
  console.error("usage: write <path> <name> <count> <startAt> <parity> | open <path> <startAt>");
  process.exit(2);
}
