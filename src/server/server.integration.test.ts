// Real server process, no network: every registered backend is forced to `failed` by fault injection and warming is off.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allBackends } from "../backends/registry.ts";
import { createKeyStore } from "../keys/store.ts";

const MAIN = join(import.meta.dir, "main.ts");
const REGISTERED = allBackends(createKeyStore({ env: () => undefined, home: "/nonexistent/search-router-test" })).map((b) => b.id);
const ALL_FAILED = REGISTERED.map((id) => `${id}=failed`).join(",");
let home: string;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "search-router-server-"));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function runServer(lines: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(["bun", "run", MAIN], {
    stdin: new Blob([`${lines.join("\n")}\n`]),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      SEARCH_ROUTER_NO_WARM: "1",
      SEARCH_ROUTER_HOME: home,
      SEARCH_ROUTER_FAULTS: ALL_FAILED,
    },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

describe("stdio server process", () => {
  test("initialize, tools/list and tools/call search with every backend failed", async () => {
    const { stdout, code } = await runServer([
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search", arguments: { query: "hedged requests tail latency" } } }),
    ]);
    expect(code).toBe(0);
    const replies = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
    expect(replies.map((r) => r.id).sort()).toEqual([1, 2, 3]);
    const byId = new Map(replies.map((r) => [r.id, r.result]));
    expect((byId.get(1) as { serverInfo: { name: string } }).serverInfo.name).toBe("search-router");
    expect((byId.get(2) as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual(["search", "read"]);
    const call = byId.get(3) as { content: { text: string }[]; isError?: boolean };
    expect(call.isError).toBeUndefined();
    const response = JSON.parse(call.content[0]!.text) as { verdict: string; hits: unknown[]; asked: Record<string, string> };
    const asked = Object.entries(response.asked);
    expect(response.verdict).toBe("not_found_in_asked");
    expect(response.hits).toEqual([]);
    // Whichever registered backends fit and are enabled were asked, and every one of them was a forced failure.
    expect(asked.length).toBeGreaterThan(0);
    for (const [backend, outcome] of asked) {
      expect(REGISTERED).toContain(backend);
      expect(outcome).toBe("failed");
    }
  });

  test("a bad line gets a parse error and an unknown method -32601, stdout stays protocol-only", async () => {
    const { stdout } = await runServer(["{nope", JSON.stringify({ jsonrpc: "2.0", id: 9, method: "nope/nope" })]);
    const replies = stdout.trim().split("\n").map((line) => JSON.parse(line) as { jsonrpc: string; error: { code: number } });
    expect(replies.map((r) => r.error.code).sort((a, b) => a - b)).toEqual([-32700, -32601]);
    for (const r of replies) expect(r.jsonrpc).toBe("2.0");
  });
});
