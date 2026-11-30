// The build of the code a process runs: the newest modification time among the source files and `package.json`,
// and the Bun version. A process whose build differs from its caller's is replaced, so a code change or a runtime
// upgrade never leaves an old one answering.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** The repository root: two levels above `src/daemon/`. */
export const REPO_ROOT = join(import.meta.dir, "..", "..");

function newestIn(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestIn(path));
    // Tests are not loaded by a running process.
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) newest = Math.max(newest, statSync(path).mtimeMs);
  }
  return newest;
}

/**
 * Whole milliseconds, a dash and the Bun version that runs this code. A missing `package.json` or `src/` counts as
 * time 0, so the build still compares. The version is in it so a process started by an older runtime is replaced too.
 */
export function buildStamp(root: string = REPO_ROOT): string {
  let newest = 0;
  try {
    newest = newestIn(join(root, "src"));
  } catch {
    // no sources: build stays 0
  }
  try {
    newest = Math.max(newest, statSync(join(root, "package.json")).mtimeMs);
  } catch {
    // no package.json
  }
  return `${Math.floor(newest)}-${Bun.version}`;
}
