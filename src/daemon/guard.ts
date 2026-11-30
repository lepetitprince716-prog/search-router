// What the background process does first, so that nothing a backend, a reader or the ledger does can end it unseen:
// its standard error goes to the log file, redacted, and an error nobody handled becomes one line there.
import { installCrashGuard } from "../runtime/crash-guard.ts";
import { redact } from "../runtime/redact.ts";
import { routeStderr } from "../runtime/stderr.ts";
import { logPath, openDaemonLog, type DaemonLog } from "./log.ts";

/** Returns the open log, or null when the log cannot be opened (the process then runs without one). */
export function guardDaemonProcess(home: string, fingerprint: string, secrets: () => readonly string[]): DaemonLog | null {
  const hide = (text: string): string => redact(text, secrets());
  const log = openDaemonLog(logPath(home, fingerprint), { redact: hide });
  const write = (line: string): void => log?.write(line);
  routeStderr(write, hide);
  installCrashGuard(write, secrets);
  return log;
}
