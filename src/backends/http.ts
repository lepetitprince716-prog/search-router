import type { Failure } from "../outcome.ts";
import { classifyHttp, retryAfterMs, USER_AGENT } from "./mcp.ts";

// Plain HTTP for the REST backends and the page readers. Every failure becomes a `Failure`;
// nothing here throws for a network, status or parse problem.

export const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

export interface FetchOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  method?: "GET" | "POST";
  headers?: Readonly<Record<string, string>>;
  body?: unknown;
  /** Maximum response body size in bytes; defaults to 5 MiB to protect long-lived processes. */
  maxBytes?: number;
  /** Statuses that mean "allowance used up" for this service, besides what `classifyHttp` already says. */
  quotaStatuses?: readonly number[];
  /** Statuses that mean this service cannot serve at all (no balance, bad account): a `failed` that is not transient. */
  permanentStatuses?: readonly number[];
}

export type Fetched = { type: "ok"; text: string; headers: Headers } | Failure;
export type FetchedJson = { type: "ok"; value: unknown; headers: Headers } | Failure;

async function readBoundedText(response: Response, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const len = Number(declared);
    if (Number.isFinite(len) && len > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return { ok: false };
    }
  }
  if (response.body === null) {
    const text = await response.text();
    return Buffer.byteLength(text, "utf8") > maxBytes ? { ok: false } : { ok: true, text };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text };
  } finally {
    reader.releaseLock();
  }
}

/** A reply as the service sent it, whatever its status. */
export interface RawReply {
  type: "reply";
  status: number;
  headers: Headers;
  text: string;
}

/**
 * One request, without judging the status: for a service whose errors say more in the body or the headers than the
 * generic rules read. Network, abort and size problems are `Failure`s; every HTTP reply is a `RawReply`.
 */
export async function fetchReply(url: string, options: FetchOptions = {}): Promise<RawReply | Failure> {
  const { fetchImpl = fetch, signal, method = "GET", headers, body, maxBytes = DEFAULT_MAX_RESPONSE_BYTES } = options;
  try {
    const response = await fetchImpl(url, {
      method,
      headers: { "user-agent": USER_AGENT, ...(body === undefined ? null : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    const read = await readBoundedText(response, maxBytes);
    if (!read.ok) return { type: "failed", transient: true, detail: `response exceeded ${maxBytes} bytes` };
    return { type: "reply", status: response.status, headers: response.headers, text: read.text };
  } catch (error) {
    const aborted = signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
    return { type: "failed", transient: true, detail: aborted ? "aborted or timed out" : `network: ${String(error).slice(0, 160)}` };
  }
}

/** The body parsed as a JSON object, or null: for reading an error body that may be anything. */
export function jsonObject(text: string): Record<string, unknown> | null {
  const parsed = parseJsonBody(text);
  return parsed.type === "ok" && typeof parsed.value === "object" && parsed.value !== null && !Array.isArray(parsed.value)
    ? (parsed.value as Record<string, unknown>)
    : null;
}

/** The JSON in a reply body, or a transient `failed` when it is not JSON. */
export function parseJsonBody(text: string): { type: "ok"; value: unknown } | Failure {
  try {
    return { type: "ok", value: JSON.parse(text) as unknown };
  } catch {
    return { type: "failed", transient: true, detail: `reply is not JSON: ${text.slice(0, 120).replace(/\s+/g, " ")}` };
  }
}

export async function fetchText(url: string, options: FetchOptions = {}): Promise<Fetched> {
  const { quotaStatuses = [], permanentStatuses = [] } = options;
  const reply = await fetchReply(url, options);
  if (reply.type !== "reply") return reply;
  const { status, headers, text } = reply;
  if (status >= 200 && status < 300) return { type: "ok", text, headers };
  if (quotaStatuses.includes(status)) {
    const wait = retryAfterMs(headers);
    const detail = `HTTP ${status}: ${text.replace(/\s+/g, " ").trim().slice(0, 160)}`;
    return { type: "quota", resumeAt: wait === null ? null : Date.now() + wait, detail };
  }
  if (permanentStatuses.includes(status)) {
    return { type: "failed", transient: false, detail: `HTTP ${status}: ${text.replace(/\s+/g, " ").trim().slice(0, 160)}` };
  }
  return classifyHttp(reply);
}

export async function fetchJson(url: string, options: FetchOptions = {}): Promise<FetchedJson> {
  const reply = await fetchText(url, { ...options, headers: { accept: "application/json", ...options.headers } });
  if (reply.type !== "ok") return reply;
  const parsed = parseJsonBody(reply.text);
  return parsed.type === "ok" ? { ...parsed, headers: reply.headers } : parsed;
}

/**
 * Open a connection to the service behind `url` before the first call: one HEAD on its origin, without
 * credentials, the answer ignored. A long-lived process calls it so the first search does not pay for the handshake.
 */
export async function warmConnection(url: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  await fetchImpl(new URL(url).origin, { method: "HEAD", headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(8000) }).then(
    (reply) => reply.body?.cancel(),
    () => undefined,
  );
}
