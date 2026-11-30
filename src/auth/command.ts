// `search-router auth [--no-open]`: starts the key onboarding page and waits until the user is done with it.
// The address printed here is the only place the page's token appears.
import { parseArgs } from "node:util";
import type { KeyStore } from "../keys/store.ts";
import { startAuthServer, type Probe } from "./server.ts";

export const AUTH_USAGE = "  auth [--no-open]";

export interface AuthCommandIo {
  keys: KeyStore;
  probe: Probe;
  /** For the OpenRouter code exchange; the global fetch when left out. */
  fetchImpl?: typeof fetch;
  /** Quiet period before the page closes itself; 15 minutes when left out. */
  idleMs?: number;
  /** Opens the address in the user's browser (`open` on macOS). */
  openUrl(url: string): Promise<void>;
  out(line: string): void;
  err(line: string): void;
}

/** The program that opens an address in the user's browser, or null on a platform without a known one. */
export function browserOpener(platform: NodeJS.Platform): string | null {
  if (platform === "darwin") return "open";
  if (platform === "linux") return "xdg-open";
  return null;
}

/** `openUrl` for the real command: throws when there is no opener, it cannot start, or it exits with an error. */
export async function openInBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const program = browserOpener(platform);
  if (program === null) throw new Error(`no browser opener on ${platform}`);
  const child = Bun.spawn([program, url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const code = await child.exited;
  if (code !== 0) throw new Error(`${program} exited with status ${code}`);
}

/** Runs the command and returns the exit code. */
export async function authCommand(args: readonly string[], io: AuthCommandIo): Promise<number> {
  let noOpen: boolean;
  try {
    const parsed = parseArgs({ args: [...args], options: { "no-open": { type: "boolean" } }, allowPositionals: false, strict: true });
    noOpen = parsed.values["no-open"] === true;
  } catch {
    io.err(`invalid arguments for auth\nusage:\n${AUTH_USAGE}`);
    return 2;
  }

  let server: Awaited<ReturnType<typeof startAuthServer>>;
  try {
    server = await startAuthServer({
      keys: io.keys,
      probe: io.probe,
      ...(io.fetchImpl === undefined ? {} : { fetchImpl: io.fetchImpl }),
      ...(io.idleMs === undefined ? {} : { idleMs: io.idleMs }),
    });
  } catch (error) {
    io.err(`cannot start the key page: ${(error as NodeJS.ErrnoException).code ?? "error"}`);
    return 1;
  }

  io.out(`Key page: ${server.url}`);
  io.out("Press Done on the page when finished. It also closes after 15 minutes without a request.");
  if (!noOpen) {
    try {
      await io.openUrl(server.url);
    } catch {
      io.err("could not open a browser: open the address above");
    }
  }
  const exit = await server.done;
  io.out(exit === "done" ? "Done." : "Closed: no request came for the quiet period.");
  return 0;
}
