#!/usr/bin/env bun
// MCP stdio server. Standard output carries protocol messages only; everything else goes to standard error.
import { processKeyStore } from "../keys/store.ts";
import { keyValues } from "../runtime/redact.ts";
import { createRuntime, parseSettings, processVars } from "../runtime/runtime.ts";
import { guardServerProcess } from "./guard.ts";
import { serve } from "./stdio.ts";

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

async function* textChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  for await (const bytes of stream) {
    const text = decoder.decode(bytes, { stream: true });
    if (text !== "") yield text;
  }
  const tail = decoder.decode();
  if (tail !== "") yield tail;
}

async function main(): Promise<void> {
  const vars = processVars();
  guardServerProcess(keyValues(processKeyStore(vars)));
  const settings = parseSettings(vars);
  if (!settings.ok) return fail(settings.error);

  // Backends, readers and the ledger are built once per process, so warmed sessions are reused.
  const runtime = createRuntime(vars, settings.settings, { longLived: true });
  if (vars.SEARCH_ROUTER_NO_WARM !== "1") runtime.warm();

  await serve(
    textChunks(Bun.stdin.stream()),
    (response) => {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    },
    runtime,
  );
  runtime.close();
  // Let the last line flush, then leave without waiting for idle connections.
  process.stdout.write("", () => process.exit(0));
}

await main();
