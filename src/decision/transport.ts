// One decision request over HTTP. Unlike `../backends/http.ts` it hands back the status and the parsed body of an
// error reply, because each provider names its content blocks and limits in the error body.
import { USER_AGENT } from "../backends/mcp.ts";
import type { Failure } from "../outcome.ts";

/** Decision replies are a few kilobytes; anything past this is not one. */
const MAX_REPLY_BYTES = 1024 * 1024;

export interface HttpReply {
  status: number;
  headers: Headers;
  text: string;
  /** The body parsed as JSON, or undefined when it is not JSON. */
  json: unknown;
}

async function readBounded(response: Response): Promise<string | null> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_REPLY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

async function send(url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<HttpReply | Failure> {
  try {
    const response = await fetchImpl(url, init);
    const text = await readBounded(response);
    if (text === null) return { type: "failed", transient: true, detail: `reply exceeded ${MAX_REPLY_BYTES} bytes` };
    return { status: response.status, headers: response.headers, text, json: parseJson(text) };
  } catch (error) {
    return { type: "failed", transient: true, detail: `network: ${String(error).slice(0, 160)}` };
  }
}

/**
 * POST a JSON body. Ends when `signal` aborts even if `fetchImpl` ignores it, so a provider's timer always holds.
 * Never throws: a network error, an oversized reply or an abort is a transient `failed`.
 */
export async function postDecision(
  url: string,
  options: { fetchImpl: typeof fetch; headers: Readonly<Record<string, string>>; body: unknown; signal: AbortSignal },
): Promise<HttpReply | Failure> {
  const { fetchImpl, headers, body, signal } = options;
  const aborted: Failure = { type: "failed", transient: true, detail: "aborted or timed out" };
  if (signal.aborted) return aborted;
  let onAbort = (): void => undefined;
  const stop = new Promise<Failure>((resolve) => {
    onAbort = () => resolve(aborted);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      send(
        url,
        {
          method: "POST",
          headers: { "user-agent": USER_AGENT, "content-type": "application/json", accept: "application/json", ...headers },
          body: JSON.stringify(body),
          signal,
        },
        fetchImpl,
      ),
      stop,
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
