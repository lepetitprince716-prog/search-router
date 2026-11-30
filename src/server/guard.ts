// What the MCP server does first: every line it writes about itself goes to standard error redacted, and an error
// nobody handled becomes one such line while the server keeps serving. Standard output stays the protocol's.
import { installCrashGuard } from "../runtime/crash-guard.ts";
import { redact } from "../runtime/redact.ts";
import { routeStderr } from "../runtime/stderr.ts";

export function guardServerProcess(secrets: () => readonly string[]): void {
  const rawWrite = process.stderr.write.bind(process.stderr);
  routeStderr(
    (line) => void rawWrite(`${line}\n`),
    (text) => redact(text, secrets()),
  );
  installCrashGuard((line) => console.error(line), secrets);
}
