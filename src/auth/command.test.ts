import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyStore } from "../keys/store.ts";
import { authCommand, type AuthCommandIo } from "./command.ts";
import { TOKEN_HEADER } from "./server.ts";

const ADDRESS = /^Key page: (http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]{43})$/;

function harness(opts: { openUrl?: (url: string) => Promise<void>; idleMs?: number } = {}) {
  const lines: string[] = [];
  const errors: string[] = [];
  const opened: string[] = [];
  const probed: string[] = [];
  let announce: (url: string) => void = () => {};
  const announced = new Promise<string>((resolve) => {
    announce = resolve;
  });
  const io: AuthCommandIo = {
    keys: createKeyStore({ env: () => undefined, home: mkdtempSync(join(tmpdir(), "search-router-auth-cmd-")) }),
    probe: async (id) => {
      probed.push(id);
      return { ok: true, detail: "fine" };
    },
    openUrl: async (url) => {
      opened.push(url);
      await opts.openUrl?.(url);
    },
    out: (line) => {
      lines.push(line);
      const url = ADDRESS.exec(line)?.[1];
      if (url !== undefined) announce(url);
    },
    err: (line) => errors.push(line),
    ...(opts.idleMs === undefined ? {} : { idleMs: opts.idleMs }),
  };
  return { io, lines, errors, opened, probed, announced };
}

async function pressDone(url: string): Promise<void> {
  const u = new URL(url);
  const response = await fetch(`${u.origin}/api/done`, {
    method: "POST",
    headers: { [TOKEN_HEADER]: u.hash.slice(1), "content-type": "application/json" },
    body: "{}",
  });
  expect(response.status).toBe(200);
}

describe("auth", () => {
  test("--no-open prints the address with the token, opens nothing, and returns 0 after Done", async () => {
    const h = harness();
    const running = authCommand(["--no-open"], h.io);
    const url = await h.announced;
    expect(h.opened).toEqual([]);
    await pressDone(url);
    expect(await running).toBe(0);
    expect(h.lines.at(-1)).toBe("Done.");
    expect(h.errors).toEqual([]);
    expect(h.probed).toEqual([]);
  });

  test("without --no-open the printed address is opened in the browser", async () => {
    const h = harness();
    const running = authCommand([], h.io);
    const url = await h.announced;
    expect(h.opened).toEqual([url]);
    await pressDone(url);
    expect(await running).toBe(0);
  });

  test("a browser that cannot be opened is reported without the address, and the page still runs", async () => {
    const h = harness({ openUrl: async () => Promise.reject(new Error("no browser")) });
    const running = authCommand([], h.io);
    await pressDone(await h.announced);
    expect(await running).toBe(0);
    expect(h.errors).toEqual(["could not open a browser: open the address above"]);
  });

  test("closes by itself after the quiet period", async () => {
    const h = harness({ idleMs: 60 });
    expect(await authCommand(["--no-open"], h.io)).toBe(0);
    expect(h.lines.at(-1)).toBe("Closed: no request came for the quiet period.");
  });

  test("unknown arguments are a usage error and start nothing", async () => {
    for (const args of [["--open"], ["extra"], ["--no-open=yes"]]) {
      const h = harness();
      expect(await authCommand(args, h.io)).toBe(2);
      expect(h.lines).toEqual([]);
      expect(h.errors[0]).toContain("usage:");
    }
  });
});
