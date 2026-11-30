// A child process for the crash-guard tests: wires the process the way the real mains do, makes the two kinds of
// unhandled error and a plain stderr line, then proves it still serves. Not a test itself and not part of the product.
// Usage: bun run guard.fixture.ts daemon <home> | server
import { processKeyStore } from "../keys/store.ts";
import { guardDaemonProcess } from "../daemon/guard.ts";
import { guardServerProcess } from "../server/guard.ts";
import { keyValues } from "./redact.ts";

const [mode, home] = process.argv.slice(2);
const vars = { SEARCH_ROUTER_HOME: home };
const secrets = keyValues(processKeyStore(vars));
if (mode === "daemon") guardDaemonProcess(home!, "0123456789ab", secrets);
else guardServerProcess(secrets);

const key = process.env.EXA_API_KEY ?? "";
void Promise.reject(new Error(`rejected https://api.example.test/search?q=private+words&k=1 with ${key}`));
await Bun.sleep(30);
setTimeout(() => {
  throw new Error(`thrown with Authorization: Bearer abcdef123456 and ${key}`);
}, 0);
await Bun.sleep(30);
console.error(`plain line https://api.example.test/x?token=zzzzzz9`);
process.stderr.write("written directly\n");

const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
const answer = await fetch(`http://127.0.0.1:${server.port}/`);
console.log(`served ${answer.status} ${await answer.text()}`);
await server.stop(true);
process.exit(0);
