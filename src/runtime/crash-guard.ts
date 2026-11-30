// A long-lived process (the MCP server, the background process) must not die for one backend's or one
// reader's mistake. A rejection nobody handled or an exception nobody caught is written as one line and the
// process keeps serving (SPEC "Execution").
import { errorLine } from "./redact.ts";

type Listeners = Pick<NodeJS.Process, "on">;

/**
 * Installs the two process-wide handlers. `write` gets one line of at most 300 characters: the error message only,
 * never its stack, and with URL queries, header values and the values of `secrets()` hidden.
 */
export function installCrashGuard(write: (line: string) => void, secrets: () => readonly string[] = () => [], target: Listeners = process): void {
  const report = (prefix: string) => (error: unknown) => {
    try {
      write(errorLine(prefix, error, secrets()));
    } catch {
      // a handler that throws would end the process it protects
    }
  };
  target.on("unhandledRejection", report("unhandled rejection: "));
  target.on("uncaughtException", report("uncaught exception: "));
}
