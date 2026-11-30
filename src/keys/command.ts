// `key list | set | add | import-env | unset`. Output names sources and lengths only, and error text never repeats an argument or a value:
// a user who pastes the value where the name belongs must not see it echoed.
import { parseArgs } from "node:util";
import { detectionError, detectKeyName } from "./detect.ts";
import { writeKeyFile } from "./keyfile.ts";
import { isKeyName, KEY_ALIASES, KEY_NAMES, keyValue, type KeyName } from "./names.ts";
import type { KeyStore } from "./store.ts";

export const KEY_USAGE = `  key list
  key set <NAME> [--clipboard]
  key add [--clipboard]
  key import-env [NAME...]
  key unset <NAME>`;

const KNOWN = `known names: ${KEY_NAMES.join(", ")}`;

export interface KeyCommandIo {
  store: KeyStore;
  /** One environment variable by name, only for `import-env`: the known names and their aliases. */
  env(name: string): string | undefined;
  /** The value typed or piped in, for `key set` and `key add` without `--clipboard`; `label` names what is asked for. */
  readSecret(label: string): Promise<string>;
  readClipboard(): string;
  out(line: string): void;
  err(line: string): void;
}

/** Runs the command and returns the exit code. */
export async function keyCommand(args: readonly string[], io: KeyCommandIo): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "list":
      return list(rest, io);
    case "set":
      return set(rest, io);
    case "add":
      return add(rest, io);
    case "import-env":
      return importEnv(rest, io);
    case "unset":
      return unset(rest, io);
    default:
      return usage(io, "key needs one of list, set, add, import-env, unset");
  }
}

function usage(io: KeyCommandIo, message: string): number {
  io.err(`${message}\nusage:\n${KEY_USAGE}`);
  return 2;
}

function flags(args: readonly string[], options: { clipboard?: { type: "boolean" } }) {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: true, strict: true });
  } catch {
    return null;
  }
}

function oneName(positionals: readonly string[], io: KeyCommandIo): KeyName | number {
  if (positionals.length !== 1) return usage(io, "expected exactly one key name");
  const name = positionals[0]!;
  if (!isKeyName(name)) return usage(io, `not a known key name (${KNOWN})`);
  return name;
}

function list(args: readonly string[], io: KeyCommandIo): number {
  if (args.length > 0) return usage(io, "key list takes no arguments");
  for (const s of io.store.statuses()) io.out(s.source === "unset" ? `${s.name}: unset` : `${s.name}: ${s.source}, ${s.length} chars`);
  return 0;
}

async function set(args: readonly string[], io: KeyCommandIo): Promise<number> {
  const parsed = flags(args, { clipboard: { type: "boolean" } });
  if (parsed === null) return usage(io, "invalid arguments for key set");
  const name = oneName(parsed.positionals, io);
  if (typeof name === "number") return name;
  const raw = await readValue(io, parsed.values.clipboard === true, `the value for ${name}`);
  if (raw === null) return 1;
  return save(io, name, raw);
}

async function add(args: readonly string[], io: KeyCommandIo): Promise<number> {
  const parsed = flags(args, { clipboard: { type: "boolean" } });
  if (parsed === null || parsed.positionals.length > 0) return usage(io, "key add takes no name: it recognises the key by its prefix");
  const raw = await readValue(io, parsed.values.clipboard === true, "the key");
  if (raw === null) return 1;
  const detected = detectKeyName(raw);
  if (!detected.ok) {
    io.err(`not saved: ${detectionError(detected.reason)} (key set <NAME>)`);
    return 2;
  }
  return save(io, detected.name, raw);
}

async function readValue(io: KeyCommandIo, clipboard: boolean, label: string): Promise<string | null> {
  try {
    return clipboard ? io.readClipboard() : await io.readSecret(label);
  } catch (error) {
    io.err(`cannot read the value: ${error instanceof Error ? error.message : "failed"}`);
    return null;
  }
}

function save(io: KeyCommandIo, name: KeyName, raw: string): number {
  const value = keyValue(raw);
  if (!value.ok) {
    io.err(`${name} not changed: ${value.error}`);
    return 2;
  }
  const written = writeKeyFile(io.store.path, new Map([[name, value.value]]));
  if (!written.ok) {
    io.err(written.error);
    return 1;
  }
  io.out(`${name}: saved to the key file, ${value.value.length} chars`);
  return 0;
}

function importEnv(args: readonly string[], io: KeyCommandIo): number {
  const names: KeyName[] = [];
  for (const arg of args) {
    if (!isKeyName(arg)) return usage(io, `not a known key name (${KNOWN})`);
    if (!names.includes(arg)) names.push(arg);
  }
  const wanted = names.length > 0 ? names : [...KEY_NAMES];

  const changes = new Map<string, string>();
  const skipped: string[] = [];
  for (const name of wanted) {
    const raw = [name, ...(KEY_ALIASES[name] ?? [])].map((n) => io.env(n)).find((v) => v !== undefined && v !== "");
    if (raw === undefined) {
      skipped.push(`${name} (not set in the environment)`);
      continue;
    }
    const value = keyValue(raw);
    if (value.ok) changes.set(name, value.value);
    else skipped.push(`${name} (${value.error})`);
  }
  if (changes.size > 0) {
    const written = writeKeyFile(io.store.path, changes);
    if (!written.ok) {
      io.err(written.error);
      return 1;
    }
  }
  io.out(changes.size === 0 ? "imported: none" : `imported: ${[...changes.keys()].join(", ")}`);
  if (skipped.length > 0) io.out(`skipped: ${skipped.join("; ")}`);
  return 0;
}

function unset(args: readonly string[], io: KeyCommandIo): number {
  const name = oneName(args, io);
  if (typeof name === "number") return name;
  const written = writeKeyFile(io.store.path, new Map([[name, null]]));
  if (!written.ok) {
    io.err(written.error);
    return 1;
  }
  io.out(`${name}: removed from the key file`);
  const left = io.store.status(name);
  if (left.source === "env") io.out(`${name} is still set in the environment`);
  return 0;
}
