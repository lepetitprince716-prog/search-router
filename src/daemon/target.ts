// The caller's side of the contract: which state file is its own, which build it runs, and whether it may use a process at all.
import { routerHome } from "../ledger/home.ts";
import { buildStamp } from "./build.ts";
import type { DaemonTarget } from "./client.ts";
import { processFingerprint } from "./fingerprint.ts";
import { statePath } from "./state.ts";

type Vars = Readonly<Record<string, string | undefined>>;

export function daemonTarget(vars: Vars): DaemonTarget {
  const fingerprint = processFingerprint();
  return { fingerprint, path: statePath(routerHome(vars), fingerprint), build: buildStamp() };
}

/** Why the background process is not used, or null when it may be: injected faults, `SEARCH_ROUTER_DAEMON=off`, or `--no-daemon`. */
export function bypassReason(vars: Vars, noDaemonFlag: boolean): string | null {
  if (noDaemonFlag) return "--no-daemon";
  if (vars.SEARCH_ROUTER_DAEMON === "off") return "SEARCH_ROUTER_DAEMON=off";
  if (vars.SEARCH_ROUTER_FAULTS !== undefined && vars.SEARCH_ROUTER_FAULTS.trim() !== "") return "SEARCH_ROUTER_FAULTS is set";
  return null;
}
