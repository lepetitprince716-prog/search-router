// Everything a long-lived process writes to standard error goes through one function that hides what must not be
// written. The background process points it at its log file; the MCP server points it at standard error itself.
import { format } from "node:util";

export interface StderrTarget {
  console: { error: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  stderr: { write: (chunk: string | Uint8Array, ...rest: unknown[]) => boolean };
}

/**
 * Replaces `console.error`, `console.warn` and `stderr.write` so that each call becomes one line passed to `write`,
 * after `redact`. A `write` that throws is swallowed: a log must not become a way to end the process.
 * Returns the function that puts the originals back.
 */
export function routeStderr(write: (line: string) => void, redact: (text: string) => string, target: StderrTarget = processTarget()): () => void {
  const original = { error: target.console.error, warn: target.console.warn, write: target.stderr.write };
  const send = (text: string): void => {
    try {
      const line = redact(text);
      if (line !== "") write(line);
    } catch {
      // see above
    }
  };
  target.console.error = (...args: unknown[]) => send(format(...args));
  target.console.warn = (...args: unknown[]) => send(format(...args));
  target.stderr.write = (chunk: string | Uint8Array) => {
    send(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  return () => {
    target.console.error = original.error;
    target.console.warn = original.warn;
    target.stderr.write = original.write;
  };
}

function processTarget(): StderrTarget {
  return { console, stderr: process.stderr } as StderrTarget;
}
