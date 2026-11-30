// The background process's error log: `$SEARCH_ROUTER_HOME/daemon-<fingerprint>.log`, mode 0600, append only. Its
// standard error used to go nowhere, so a ledger that could not be written or a backend that kept failing was
// invisible. Every line is redacted before it is written: no key, no token, no header value, no URL with a query.
import { chmodSync, closeSync, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

export const LOG_PREFIX = "daemon-";
export const LOG_SUFFIX = ".log";

/** Over this size at start, the file is cut to its last `LOG_KEEP_BYTES`. */
export const LOG_MAX_BYTES = 256 * 1024;
export const LOG_KEEP_BYTES = 64 * 1024;
/** A message longer than this is cut: one runaway line must not fill the file. */
const MAX_MESSAGE_CHARS = 2000;

export function logPath(home: string, fingerprint: string): string {
  return join(home, `${LOG_PREFIX}${fingerprint}${LOG_SUFFIX}`);
}

export interface DaemonLog {
  readonly path: string;
  /** Appends one line: the time, then the message with every secret hidden. Never throws. */
  write(message: string): void;
  /** Lines written since this process opened the log. */
  lines(): number;
  close(): void;
}

export interface LogOptions {
  now?: () => number;
  /** Hides what must not be written (`runtime/redact.ts`). */
  redact: (text: string) => string;
}

/** Cuts the file behind `fd` to its last `LOG_KEEP_BYTES`, starting at a line boundary, when it is over `LOG_MAX_BYTES`. */
function trimToTail(fd: number): void {
  const size = fstatSync(fd).size;
  if (size <= LOG_MAX_BYTES) return;
  const tail = Buffer.alloc(LOG_KEEP_BYTES);
  const read = readSync(fd, tail, 0, LOG_KEEP_BYTES, size - LOG_KEEP_BYTES);
  const firstBreak = tail.subarray(0, read).indexOf(0x0a);
  const kept = firstBreak < 0 ? tail.subarray(0, read) : tail.subarray(firstBreak + 1, read);
  ftruncateSync(fd, 0);
  writeSync(fd, kept); // the file is open for append: this lands at its new start
}

/**
 * Opens the log for append (mode 0600, also on a file that existed with another mode) and trims it as above.
 * Returns null when it cannot be opened (a read-only folder): the process then runs without a log.
 */
export function openDaemonLog(path: string, options: LogOptions): DaemonLog | null {
  const now = options.now ?? Date.now;
  let fd: number;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    fd = openSync(path, "a+", 0o600);
    chmodSync(path, 0o600);
    trimToTail(fd);
  } catch {
    return null;
  }
  let lines = 0;
  let open = true;
  return {
    path,
    write(message) {
      if (!open) return;
      try {
        writeSync(fd, `${new Date(now()).toISOString()} ${options.redact(message).slice(0, MAX_MESSAGE_CHARS)}\n`);
        lines++;
      } catch {
        // the log cannot report its own failure
      }
    },
    lines: () => lines,
    close() {
      if (!open) return;
      open = false;
      closeSync(fd);
    },
  };
}
