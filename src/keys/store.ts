// The one way to read a key: the environment variable of that name first, then the secret file.
// Nothing here returns or logs a value except `get`, which hands it to the backend that sends it.
import { statSync } from "node:fs";
import { keysPath, routerHome } from "../ledger/home.ts";
import { KEY_ALIASES, KEY_NAMES, type KeyName, type KeySource, type KeyStatus } from "./names.ts";
import { parseKeyFile, readKeyFileText } from "./keyfile.ts";

export interface KeyStore {
  /** The value, or undefined when unset. For the code that sends it; never print it. */
  get(name: KeyName): string | undefined;
  status(name: KeyName): KeyStatus;
  statuses(): KeyStatus[];
  /** The secret file this store reads and writes. */
  readonly path: string;
}

export interface KeyStoreOptions {
  /** Reads one environment variable by name. Called only with known names and their aliases. */
  env: (name: string) => string | undefined;
  /** Directory holding `keys.env`. */
  home: string;
}

export function createKeyStore(options: KeyStoreOptions): KeyStore {
  const path = keysPath({ SEARCH_ROUTER_HOME: options.home });
  let cache: { stamp: string; values: Map<string, string> } | null = null;
  let warned = false;

  // The file is read again when it was replaced or changed, so a long-lived server sees `key set`.
  function fileValues(): Map<string, string> {
    let stamp: string;
    try {
      const stat = statSync(path);
      stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch {
      return new Map();
    }
    if (cache !== null && cache.stamp === stamp) return cache.values;
    try {
      const values = parseKeyFile(readKeyFileText(path));
      cache = { stamp, values };
      return values;
    } catch (error) {
      if (!warned) {
        warned = true;
        console.error(`search-router: cannot read the key file: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
      }
      return new Map();
    }
  }

  function resolveKey(name: KeyName): { value: string | undefined; source: KeySource } {
    const names = [name, ...(KEY_ALIASES[name] ?? [])];
    for (const n of names) {
      const fromEnv = options.env(n);
      if (fromEnv !== undefined && fromEnv !== "") return { value: fromEnv, source: "env" };
    }
    const file = fileValues();
    for (const n of names) {
      const fromFile = file.get(n);
      if (fromFile !== undefined) return { value: fromFile, source: "file" };
    }
    return { value: undefined, source: "unset" };
  }

  const status = (name: KeyName): KeyStatus => {
    const { value, source } = resolveKey(name);
    return { name, source, length: value?.length ?? 0 };
  };

  return {
    path,
    get: (name) => resolveKey(name).value,
    status,
    statuses: () => KEY_NAMES.map(status),
  };
}

/** The store for this process: the real environment, the home from `SEARCH_ROUTER_HOME`. */
export function processKeyStore(vars: Readonly<Record<string, string | undefined>>): KeyStore {
  return createKeyStore({ env: (name) => process.env[name], home: routerHome(vars) });
}
