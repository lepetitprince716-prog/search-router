// The secret file: one `NAME=value` per line, no quotes, `#` starts a comment line, the last line of a name wins.
// Writes keep every other line, go through a temporary file and a rename, and refuse to run inside a git working tree.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

function nameOf(line: string): string | null {
  return LINE.exec(line)?.[1] ?? null;
}

/** Values by name. A name whose last line has an empty value is absent. */
export function parseKeyFile(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("#")) continue;
    const match = LINE.exec(line.replace(/\r$/, ""));
    if (match === null) continue;
    const value = (match[2] ?? "").trim();
    if (value === "") values.delete(match[1]!);
    else values.set(match[1]!, value);
  }
  return values;
}

/** Applies changes to the text: a string sets the name, null removes it. Other lines stay as they are. */
export function editKeyFile(text: string, changes: ReadonlyMap<string, string | null>): string {
  const lines = text === "" ? [] : text.split("\n");
  const endsWithNewline = lines.length > 0 && lines[lines.length - 1] === "";
  if (endsWithNewline) lines.pop();
  const pending = new Map(changes);
  // Walk backwards so the last line of a name is the one rewritten and earlier duplicates are dropped.
  const kept: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const name = line.trimStart().startsWith("#") ? null : nameOf(line);
    if (name === null || !changes.has(name)) {
      kept.push(line);
      continue;
    }
    const wanted = pending.get(name);
    if (wanted !== undefined && wanted !== null) {
      kept.push(`${name}=${wanted}`);
      pending.delete(name);
    }
    // A removed name, or an earlier duplicate of a rewritten one, is dropped.
  }
  kept.reverse();
  for (const [name, value] of pending) if (value !== null) kept.push(`${name}=${value}`);
  return kept.length === 0 ? "" : `${kept.join("\n")}\n`;
}

/** Missing file is empty; any other failure is reported by the caller. */
export function readKeyFileText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** The git working tree that contains `dir`, found by walking up from the nearest existing directory. */
export function gitTreeAround(dir: string): string | null {
  let current = resolve(dir);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  current = realpathSync(current);
  for (;;) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export type WriteResult = { ok: true } | { ok: false; error: string };

/** Applies `changes` to the secret file at `path` (directory 0700, file 0600). */
export function writeKeyFile(path: string, changes: ReadonlyMap<string, string | null>): WriteResult {
  const dir = dirname(path);
  const tree = gitTreeAround(dir);
  if (tree !== null) {
    return { ok: false, error: `refusing to write secrets: the key file directory is inside a git working tree (${tree}). Point SEARCH_ROUTER_HOME at a directory outside any repository.` };
  }
  let before: string;
  try {
    before = readKeyFileText(path);
  } catch (error) {
    return { ok: false, error: `cannot read the key file: ${(error as NodeJS.ErrnoException).code ?? "error"}` };
  }
  const after = editKeyFile(before, changes);
  if (after === before) return { ok: true };

  const temp = join(dir, `.keys.env.${process.pid}.tmp`);
  let fd: number | null = null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    fd = openSync(temp, "wx", 0o600);
    writeSync(fd, after);
    closeSync(fd);
    fd = null;
    chmodSync(temp, 0o600);
    renameSync(temp, path);
    return { ok: true };
  } catch (error) {
    if (fd !== null) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      // nothing to clean up
    }
    return { ok: false, error: `cannot write the key file: ${(error as NodeJS.ErrnoException).code ?? "error"}` };
  }
}
