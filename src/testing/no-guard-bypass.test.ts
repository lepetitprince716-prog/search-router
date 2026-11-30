import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// The fetch that the Bun namespace carries is a read-only, non-configurable property, and so is the namespace itself,
// so the preload cannot wrap it (checked on Bun 1.4.4). Code that calls it would reach the network unseen. Until the
// runtime allows wrapping, the source is pinned instead: nothing may reach for that function. The scan is best effort:
// it reads the usual spellings and is not meant to stop code written to avoid it (an alias of `Bun`, a computed key).
const BYPASSES: { name: string; pattern: RegExp }[] = [
  { name: "property access on the Bun namespace", pattern: /\bBun\s*(\?\.|\.|\[)\s*["'`]?fetch\b/ },
  { name: "destructuring from the Bun namespace", pattern: /\{[^}]*\bfetch\b[^}]*\}\s*=\s*Bun\b/ },
  { name: "named import from the bun module", pattern: /import\s*(type\s*)?\{[^}]*\bfetch\b[^}]*\}\s*from\s*["']bun["']/ },
];

const SELF = "no-guard-bypass.test.ts";

async function findBypasses(roots: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const root of roots) {
    for await (const path of new Bun.Glob("**/*.ts").scan({ cwd: root, absolute: true })) {
      if (path.endsWith(`/${SELF}`) || path.includes("/node_modules/")) continue;
      const text = await Bun.file(path).text();
      for (const { name, pattern } of BYPASSES) if (pattern.test(text)) found.push(`${path}: ${name}`);
    }
  }
  return found;
}

describe("nothing reaches for the fetch the preload cannot wrap", () => {
  test("the Bun namespace's fetch cannot be replaced, which is why the source is scanned", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Bun, "fetch");
    expect(descriptor?.writable).toBe(false);
    expect(descriptor?.configurable).toBe(false);
  });

  test("the scanner recognises each way of reaching it", () => {
    const samples = ['await Bun.fetch(url)', 'Bun?.fetch(url)', 'Bun["fetch"](url)', "const { fetch } = Bun;", 'const { file, fetch: f } = Bun', 'import { fetch } from "bun";', 'import { serve, fetch as f } from "bun"'];
    for (const sample of samples) expect(BYPASSES.some(({ pattern }) => pattern.test(sample))).toBe(true);
    for (const sample of ["await fetch(url)", "globalThis.fetch(url)", "Bun.file(path)", 'import { serve } from "bun"']) {
      expect(BYPASSES.some(({ pattern }) => pattern.test(sample))).toBe(false);
    }
  });

  test("no source, test or eval file uses it", async () => {
    const roots = [fileURLToPath(new URL("..", import.meta.url)), fileURLToPath(new URL("../../eval", import.meta.url))];
    expect(await findBypasses(roots)).toEqual([]);
  });
});
