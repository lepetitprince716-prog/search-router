// Where `key set` and `key add` get a value from: the clipboard, a hidden prompt on a terminal, or the first line of a pipe.
import { spawnSync } from "node:child_process";

export function readClipboard(): string {
  if (process.platform !== "darwin") throw new Error("--clipboard works on macOS only (it runs pbpaste)");
  const run = spawnSync("pbpaste", [], { encoding: "utf8" });
  if (run.error !== undefined || run.status !== 0) throw new Error("pbpaste failed");
  return run.stdout;
}

/** On a terminal: asks with echo off. On a pipe: the first line. */
export async function readSecret(label: string): Promise<string> {
  if (process.stdin.isTTY) return promptHidden(`Paste ${label} (input is hidden), then press Enter: `);
  return firstLine(await new Response(Bun.stdin.stream()).text());
}

export function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0] ?? "";
}

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let value = "";
    const finish = (done: () => void): void => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      done();
    };
    const onData = (chunk: Buffer): void => {
      for (const char of chunk.toString("utf8")) {
        if (char === "\r" || char === "\n") return finish(() => resolve(value));
        if (char === "\u0003" || char === "\u0004") return finish(() => reject(new Error("cancelled")));
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    process.stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}
