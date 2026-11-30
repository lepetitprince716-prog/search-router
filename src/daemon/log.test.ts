import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "../runtime/redact.ts";
import { LOG_KEEP_BYTES, LOG_MAX_BYTES, logPath, openDaemonLog, type DaemonLog } from "./log.ts";

let dir = "";
const open: DaemonLog[] = [];
afterEach(() => {
  for (const log of open.splice(0)) log.close();
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
  dir = "";
});

function setup(): string {
  dir = mkdtempSync(join(tmpdir(), "search-router-log-"));
  return join(dir, "nested", logPath("", "0123456789ab"));
}

function begin(path: string, now = () => Date.parse("2026-11-17T12:00:00Z")): DaemonLog {
  const log = openDaemonLog(path, { redact: (text) => redact(text, ["exa-0123456789"]), now });
  if (log === null) throw new Error("log did not open");
  open.push(log);
  return log;
}

describe("the daemon log", () => {
  test("is named after the fingerprint, inside the home", () => {
    expect(logPath("/h", "0123456789ab")).toBe("/h/daemon-0123456789ab.log");
  });

  test("is created with mode 0600, also inside a folder it had to create", () => {
    const path = setup();
    begin(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("a file that existed with a wider mode is closed to 0600", () => {
    const path = setup();
    begin(path).close();
    chmodSync(path, 0o644);
    begin(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("appends: a second process keeps what the first wrote, and the count is for this process only", () => {
    const path = setup();
    const first = begin(path);
    first.write("one");
    first.write("two");
    expect(first.lines()).toBe(2);
    first.close();
    const second = begin(path);
    expect(second.lines()).toBe(0);
    second.write("three");
    expect(second.lines()).toBe(1);
    expect(readFileSync(path, "utf8").trimEnd().split("\n").map((l) => l.slice(25))).toEqual(["one", "two", "three"]);
  });

  test("a line starts with the time and holds no key, no token, no header value, no query", () => {
    const path = setup();
    const log = begin(path);
    log.write("failed https://api.example.test/s?q=private+words with exa-0123456789 and Authorization: Bearer abcdef123456\nsecond line");
    const text = readFileSync(path, "utf8");
    expect(text).toBe("2026-11-17T12:00:00.000Z failed https://api.example.test/s with [key] and Authorization: [hidden] second line\n");
  });

  test("a runaway message is cut", () => {
    const path = setup();
    const log = begin(path);
    log.write("x".repeat(50_000));
    expect(statSync(path).size).toBeLessThan(2100);
  });

  test("a log over 256 KiB is cut to its last 64 KiB at a line start when the process opens it", () => {
    const path = setup();
    begin(path).close();
    const lines = Array.from({ length: 6000 }, (_, i) => `line ${String(i).padStart(5, "0")} ${"y".repeat(40)}`);
    writeFileSync(path, `${lines.join("\n")}\n`);
    expect(statSync(path).size).toBeGreaterThan(LOG_MAX_BYTES);
    const log = begin(path);
    const kept = readFileSync(path, "utf8");
    expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(LOG_KEEP_BYTES);
    expect(Buffer.byteLength(kept)).toBeGreaterThan(LOG_KEEP_BYTES - 200);
    expect(kept.startsWith("line ")).toBe(true);
    expect(kept.trimEnd().split("\n").at(-1)).toBe(lines.at(-1)!);
    log.write("after");
    expect(readFileSync(path, "utf8").endsWith(" after\n")).toBe(true);
    expect(log.lines()).toBe(1);
  });

  test("a log of exactly 256 KiB is left alone", () => {
    const path = setup();
    begin(path).close();
    writeFileSync(path, `${"z".repeat(LOG_MAX_BYTES - 1)}\n`);
    begin(path);
    expect(statSync(path).size).toBe(LOG_MAX_BYTES);
  });

  test("a folder it cannot create gives no log instead of an error", () => {
    dir = mkdtempSync(join(tmpdir(), "search-router-log-"));
    writeFileSync(join(dir, "file"), "");
    expect(openDaemonLog(join(dir, "file", "inner", "x.log"), { redact: (t) => t })).toBeNull();
    expect(existsSync(join(dir, "file", "inner"))).toBe(false);
  });

  test("writing after close does nothing and does not throw", () => {
    const path = setup();
    const log = begin(path);
    log.close();
    expect(() => log.write("late")).not.toThrow();
    expect(log.lines()).toBe(0);
  });
});
