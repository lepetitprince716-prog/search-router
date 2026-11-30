// The background process: `search-router daemon run`. Started by the CLI, detached, with the caller's environment;
// never run by hand.
import { processKeyStore } from "../keys/store.ts";
import { routerHome } from "../ledger/home.ts";
import { keyValues } from "../runtime/redact.ts";
import { createRuntime, parseSettings, processVars } from "../runtime/runtime.ts";
import { buildStamp } from "./build.ts";
import { guardDaemonProcess } from "./guard.ts";
import { processFingerprint } from "./fingerprint.ts";
import { drainMs, parseIdleMs, startDaemon } from "./server.ts";

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

export async function runDaemonProcess(): Promise<void> {
  const vars = processVars();
  // Callers never use a background process while faults are injected, and a process that injected them
  // would answer other callers with them.
  if (vars.SEARCH_ROUTER_FAULTS !== undefined && vars.SEARCH_ROUTER_FAULTS.trim() !== "") return fail("SEARCH_ROUTER_FAULTS is set: no background process");
  const settings = parseSettings(vars);
  if (!settings.ok) return fail(settings.error);
  const idle = parseIdleMs(vars.SEARCH_ROUTER_DAEMON_IDLE_MIN);
  if (!idle.ok) return fail(idle.error);

  // Standard error of this process goes nowhere (`spawn.ts`): what it has to say goes to the log, redacted, and an
  // error nobody handled is one line there while the process keeps serving. Opened after the checks above, so a
  // refused start leaves the home as it was.
  const home = routerHome(vars);
  const fingerprint = processFingerprint();
  const log = guardDaemonProcess(home, fingerprint, keyValues(processKeyStore(vars)));

  const runtime = createRuntime(vars, settings.settings, { longLived: true });
  const started = await startDaemon({
    home,
    fingerprint,
    build: buildStamp(),
    answerer: runtime,
    idleMs: idle.idleMs,
    drainMs: drainMs(settings.settings.config),
    ...(log === null ? {} : { logLines: () => log.lines() }),
  });
  if (started.type === "already-running") {
    runtime.close();
    log?.close();
    process.exit(0);
  }
  if (vars.SEARCH_ROUTER_NO_WARM !== "1") runtime.warm();
  await started.daemon.stopped;
  runtime.close();
  log?.close();
  process.exit(0);
}
