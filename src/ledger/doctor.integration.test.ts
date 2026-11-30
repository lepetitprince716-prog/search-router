// `search-router doctor` as a real process with an empty home: one key in its environment, nothing inherited.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "cli.ts");

async function doctor(args: string[]): Promise<{ stdout: string; code: number }> {
  const home = mkdtempSync(join(tmpdir(), "search-router-doctor-"));
  const child = Bun.spawn([process.execPath, "run", CLI, "doctor", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: home, SEARCH_ROUTER_HOME: home, GITHUB_TOKEN: "test-key-000" },
  });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { stdout, code };
}

test("doctor shows the new backends, the readers and one line per decision provider, never a key value", async () => {
  const { stdout, code } = await doctor([]);
  expect(code).toBe(0);
  expect(stdout).toMatch(/^github: enabled; key GITHUB_TOKEN from env, 12 chars; cooldown none;/m);
  expect(stdout).toMatch(/^stackexchange: enabled; key STACKEXCHANGE_KEY unset; /m);
  expect(stdout).toMatch(/^baidu: disabled; key QIANFAN_API_KEY unset; /m);
  expect(stdout).toMatch(/^you: enabled; key not needed; /m);
  expect(stdout).toMatch(/^jina: enabled; key JINA_API_KEY unset; /m);
  expect(stdout).toMatch(/^decision gemini: key GEMINI_API_KEY unset; 0 calls today; no calls yet; cooldown none; budget 10000\/10000 daily left$/m);
  expect(stdout).toMatch(/^decision jev: key JEV_API_KEY unset; 0 calls today; no calls yet; cooldown none; budget unknown$/m);
  expect(stdout).toMatch(/^decision openrouter: key OPENROUTER_API_KEY unset; 0 calls today; no calls yet; cooldown none; budget unknown$/m);
  expect(stdout).not.toContain("test-key-000");
});

test("doctor --json gives the backend and reader rows and the decision rows", async () => {
  const { stdout, code } = await doctor(["--json"]);
  expect(code).toBe(0);
  const parsed = JSON.parse(stdout) as { backends: { backend: string }[]; decision: { provider: string }[] };
  expect(parsed.backends.map((r) => r.backend)).toContain("github-issues");
  expect(parsed.backends.map((r) => r.backend)).toContain("tinyfish-fetch");
  expect(parsed.decision.map((r) => r.provider)).toEqual(["gemini", "jev", "openrouter"]);
  expect(stdout).not.toContain("test-key-000");
});
