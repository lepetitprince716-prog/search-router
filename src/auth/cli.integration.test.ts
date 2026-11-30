// `search-router auth` as a real process: the CLI child gets an empty home and no inherited variables, so no key.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserOpener, openInBrowser } from "./command.ts";
import { TOKEN_HEADER } from "./server.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");
const ADDRESS = /^Key page: (http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]{43})$/;

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<{ line: string; rest: Promise<string> }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  const rest = (async () => {
    let tail = text.slice(text.indexOf("\n") + 1);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return tail;
      tail += decoder.decode(value, { stream: true });
    }
  })();
  return { line: text.split("\n")[0]!, rest };
}

test("auth --no-open prints the key page address first and exits 0 when the page says it is done", async () => {
  const home = mkdtempSync(join(tmpdir(), "search-router-auth-cli-"));
  const child = Bun.spawn([process.execPath, "run", CLI, "auth", "--no-open"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: home, SEARCH_ROUTER_HOME: home },
  });
  try {
    const { line, rest } = await firstLine(child.stdout);
    const address = ADDRESS.exec(line)?.[1];
    expect(address).toBeDefined();
    const url = new URL(address!);

    const refused = await fetch(`${url.origin}/api/done`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(refused.status).toBe(403);
    const done = await fetch(`${url.origin}/api/done`, {
      method: "POST",
      headers: { [TOKEN_HEADER]: url.hash.slice(1), "content-type": "application/json" },
      body: "{}",
    });
    expect(done.status).toBe(200);

    expect(await child.exited).toBe(0);
    expect((await rest).trim().split("\n").at(-1)).toBe("Done.");
    expect(await new Response(child.stderr).text()).toBe("");
    // The command opens the ledger where `doctor` does.
    expect(existsSync(join(home, "ledger.db"))).toBe(true);
  } finally {
    child.kill();
  }
});

test("auth with an unknown flag exits 2 without starting a page", async () => {
  const home = mkdtempSync(join(tmpdir(), "search-router-auth-cli-"));
  const child = Bun.spawn([process.execPath, "run", CLI, "auth", "--open-later"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: home, SEARCH_ROUTER_HOME: home },
  });
  expect(await child.exited).toBe(2);
  expect(await new Response(child.stdout).text()).toBe("");
});

test("the usage text names the auth command", async () => {
  const child = Bun.spawn([process.execPath, "run", CLI], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "" } });
  expect(await child.exited).toBe(2);
  expect(await new Response(child.stderr).text()).toContain("  auth [--no-open]");
});

test("the browser is opened with open on macOS and xdg-open on Linux; elsewhere opening fails", async () => {
  expect(browserOpener("darwin")).toBe("open");
  expect(browserOpener("linux")).toBe("xdg-open");
  expect(browserOpener("win32")).toBeNull();
  await expect(openInBrowser("http://127.0.0.1:1/#t", "win32")).rejects.toThrow("no browser opener on win32");
});
