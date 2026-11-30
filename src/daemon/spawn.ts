// Starts a background process for the next call: detached, so it outlives the command that started it, and not waited for.

/**
 * The background process is the file that is running now, started again with `daemon run`: `src/cli.ts` for the
 * command line, whatever folder the repository lies in. No path is computed from a repository root.
 */
export function daemonCommandLine(entry: string = Bun.main): string[] {
  return [process.execPath, entry, "daemon", "run"];
}

/**
 * The child gets the caller's environment unless one is passed: it needs the proxy and key variables that made up the
 * caller's fingerprint.
 * Its working folder is the file system root, so a `.env` or `bunfig.toml` in the caller's folder does not shape a
 * process that serves other callers. Never throws: a process that cannot start costs the caller nothing but the speed-up.
 */
export function spawnDaemon(entry: string = Bun.main, env: Record<string, string | undefined> = process.env): void {
  try {
    const child = Bun.spawn(daemonCommandLine(entry), {
      cwd: "/",
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
      env,
    });
    child.unref();
  } catch {
    // no background process this time
  }
}
