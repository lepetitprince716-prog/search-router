import { homedir } from "node:os";
import { join } from "node:path";

type Vars = Readonly<Record<string, string | undefined>>;

/** `$SEARCH_ROUTER_HOME`, default `~/.search-router`. */
export function routerHome(vars: Vars): string {
  const set = vars.SEARCH_ROUTER_HOME;
  return set !== undefined && set !== "" ? set : join(homedir(), ".search-router");
}

export function ledgerPath(vars: Vars): string {
  return join(routerHome(vars), "ledger.db");
}

/** The local secret file, `NAME=value` per line. */
export function keysPath(vars: Vars): string {
  return join(routerHome(vars), "keys.env");
}
