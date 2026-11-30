import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempHome } from "./fakes.ts";
import { createState, readState, removeMalformedState, removeState, stateFiles, statePath, type DaemonState } from "./state.ts";

const STATE: DaemonState = { pid: 4242, port: 51234, token: "tok-1", build: "1700000000000", startedAt: 1_700_000_000_000 };
const homes: { cleanup(): void }[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) h.cleanup();
});
function home(): string {
  const h = tempHome();
  homes.push(h);
  return h.dir;
}

describe("state file", () => {
  test("is named by the fingerprint, written with mode 0600, and read back unchanged", () => {
    const dir = home();
    const path = statePath(dir, "0123456789ab");
    expect(path).toBe(join(dir, "daemon-0123456789ab.json"));
    expect(createState(path, STATE)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readState(path)).toEqual(STATE);
    expect(readdirSync(dir)).toEqual(["daemon-0123456789ab.json"]);
  });

  test("a second create leaves the first file alone", () => {
    const path = statePath(home(), "0123456789ab");
    expect(createState(path, STATE)).toBe(true);
    expect(createState(path, { ...STATE, token: "tok-2" })).toBe(false);
    expect(readState(path)?.token).toBe("tok-1");
  });

  test("creates a missing home with mode 0700", () => {
    const path = statePath(join(home(), "fresh"), "0123456789ab");
    expect(createState(path, STATE)).toBe(true);
    expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
  });

  test("a missing, malformed or incomplete file reads as null", () => {
    const dir = home();
    const path = statePath(dir, "0123456789ab");
    expect(readState(path)).toBeNull();
    writeFileSync(path, "{nope");
    expect(readState(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ ...STATE, port: 70_000 }));
    expect(readState(path)).toBeNull();
    writeFileSync(path, JSON.stringify({ ...STATE, token: "" }));
    expect(readState(path)).toBeNull();
  });

  test("removal needs the pid and the token that were read", () => {
    const path = statePath(home(), "0123456789ab");
    createState(path, STATE);
    removeState(path, { pid: STATE.pid, token: "someone-else" });
    expect(readState(path)).toEqual(STATE);
    removeState(path, { pid: STATE.pid + 1, token: STATE.token });
    expect(readState(path)).toEqual(STATE);
    removeState(path, STATE);
    expect(readState(path)).toBeNull();
    removeState(path, STATE); // already gone: no error
  });

  test("a file written after the read is not removed, whether the old one was valid or malformed", () => {
    const path = statePath(home(), "0123456789ab");
    // The old file was read, then another process linked its own.
    createState(path, { ...STATE, pid: 7, token: "fresh" });
    removeState(path, STATE);
    expect(readState(path)?.token).toBe("fresh");
    removeMalformedState(path);
    expect(readState(path)?.token).toBe("fresh");
  });

  test("a missing file stays missing, a malformed one is removed", () => {
    const path = statePath(home(), "0123456789ab");
    removeMalformedState(path); // nothing there: no error
    writeFileSync(path, "garbage");
    removeMalformedState(path);
    expect(readdirSync(join(path, ".."))).toEqual([]);
  });

  test("stateFiles lists daemon files only", () => {
    const dir = home();
    createState(statePath(dir, "aaaaaaaaaaaa"), STATE);
    createState(statePath(dir, "bbbbbbbbbbbb"), STATE);
    writeFileSync(join(dir, "ledger.db"), "");
    writeFileSync(join(dir, "daemon-notahash.json"), "");
    expect(stateFiles(dir).map((f) => f.fingerprint).sort()).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
    expect(stateFiles(join(dir, "missing"))).toEqual([]);
  });
});
