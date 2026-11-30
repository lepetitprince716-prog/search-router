import { describe, expect, test } from "bun:test";
import type { RpcResponse } from "./handle.ts";
import { serve } from "./stdio.ts";
import type { ToolDeps } from "./tools.ts";

async function* chunks(...parts: string[]): AsyncGenerator<string> {
  for (const part of parts) yield part;
}

const never: ToolDeps = {
  async search() {
    throw new Error("not used");
  },
  async read() {
    throw new Error("not used");
  },
};

async function run(input: AsyncIterable<string>, deps: ToolDeps = never): Promise<RpcResponse[]> {
  const out: RpcResponse[] = [];
  await serve(input, (r) => out.push(r), deps);
  return out;
}

describe("serve", () => {
  test("one reply per request line, none for notifications, lines split across chunks", async () => {
    const out = await run(
      chunks(
        '{"jsonrpc":"2.0","id":1,"met',
        'hod":"ping"}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n\n',
        '{"jsonrpc":"2.0","id":2,"method":"ping"}',
      ),
    );
    expect(out.map((r) => r.id)).toEqual([1, 2]);
  });

  test("invalid JSON is a parse error with a null id and does not stop the stream", async () => {
    const out = await run(chunks("{oops\n", '{"jsonrpc":"2.0","id":5,"method":"ping"}\n'));
    expect(out).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
      { jsonrpc: "2.0", id: 5, result: {} },
    ]);
  });

  test("a slow tool call does not hold back ping, and end of input waits for it", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow: ToolDeps = {
      ...never,
      async search() {
        await gate;
        throw new Error("done late");
      },
    };
    const out: RpcResponse[] = [];
    const finished = serve(
      chunks(
        '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"query":"x"}}}\n',
        '{"jsonrpc":"2.0","id":2,"method":"ping"}\n',
      ),
      (r) => out.push(r),
      slow,
    );
    await Bun.sleep(30);
    expect(out.map((r) => r.id)).toEqual([2]);
    release();
    await finished;
    expect(out.map((r) => r.id)).toEqual([2, 1]);
  });
});
