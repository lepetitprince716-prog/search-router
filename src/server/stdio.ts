// Line-delimited JSON-RPC over a text stream. Requests run concurrently: a slow search never blocks `ping`.
import { handleMessage, parseErrorResponse, type RpcResponse } from "./handle.ts";
import type { ToolDeps } from "./tools.ts";

/**
 * Read `input` until it ends, answer every line through `write`, and return once all answers are written.
 * `write` gets one complete JSON text per call and adds the line break itself.
 */
export async function serve(input: AsyncIterable<string>, write: (response: RpcResponse) => void, deps: ToolDeps): Promise<void> {
  const pending = new Set<Promise<void>>();

  const answer = (line: string): void => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      write(parseErrorResponse());
      return;
    }
    const task = handleMessage(value, deps)
      .then((response) => {
        if (response !== null) write(response);
      })
      .finally(() => pending.delete(task));
    pending.add(task);
  };

  let buffer = "";
  for await (const chunk of input) {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line !== "") answer(line);
      newline = buffer.indexOf("\n");
    }
  }
  const rest = buffer.trim();
  if (rest !== "") answer(rest);
  await Promise.all(pending);
}
