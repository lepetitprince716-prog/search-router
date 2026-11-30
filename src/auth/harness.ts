// Starts real auth servers on 127.0.0.1 with a key store in a fresh temporary home, for the tests in this folder.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyStore } from "../keys/store.ts";
import { startAuthServer, TOKEN_HEADER, type AuthServer, type AuthServerDeps, type ProbeResult } from "./server.ts";

export interface Booted {
  server: AuthServer;
  token: string;
  base: string;
  file: string;
  probed: string[];
}

const running: AuthServer[] = [];

/** For `afterEach`: stops every server `boot` started. */
export function stopAll(): void {
  for (const server of running.splice(0)) server.stop();
}

export async function boot(opts: { env?: Record<string, string>; preset?: string; probe?: (id: string) => Promise<ProbeResult>; deps?: Partial<AuthServerDeps> } = {}): Promise<Booted> {
  const home = mkdtempSync(join(tmpdir(), "search-router-auth-"));
  const file = join(home, "keys.env");
  if (opts.preset !== undefined) writeFileSync(file, opts.preset, { mode: 0o600 });
  const probed: string[] = [];
  const server = await startAuthServer({
    keys: createKeyStore({ env: (name) => opts.env?.[name], home }),
    probe: async (id) => {
      probed.push(id);
      return opts.probe === undefined ? { ok: true, detail: "1 result" } : opts.probe(id);
    },
    ...opts.deps,
  });
  running.push(server);
  return { server, token: new URL(server.url).hash.slice(1), base: `http://127.0.0.1:${server.port}`, file, probed };
}

export function api(b: Booted, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const init: RequestInit = { headers: { [TOKEN_HEADER]: b.token, ...headers } };
  if (body !== undefined) {
    init.method = "POST";
    init.headers = { "content-type": "application/json", ...init.headers };
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  return fetch(`${b.base}${path}`, init);
}

export const fileText = (b: Booted): string => (existsSync(b.file) ? readFileSync(b.file, "utf8") : "");

