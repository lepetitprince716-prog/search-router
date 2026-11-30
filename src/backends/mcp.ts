import type { Failure } from "../outcome.ts";

// Minimal MCP-over-HTTP client (JSON-RPC 2.0 by POST). Responses are JSON or an SSE stream.
// Stateless servers take `tools/call` directly; session servers need `initialize` first.

export const USER_AGENT = "search-router/0.1.0";
export const PROTOCOL_VERSION = "2025-06-18";

export type ToolResult = { type: "ok"; value: unknown } | Failure;

export interface McpOptions {
  url: string;
  headers?: Readonly<Record<string, string>>;
  /** Run `initialize` and keep the session id before the first call. */
  session: boolean;
  fetchImpl?: typeof fetch;
  /** Limit for what the client runs on its own account, not for a caller: `initialize` and `warm`. Default 8 s. */
  ownTimeoutMs?: number;
}

export const OWN_TIMEOUT_MS = 8000;

interface RpcMessage {
  id?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

interface Reply {
  status: number;
  headers: Headers;
  text: string;
}

// --- response parsing -------------------------------------------------------------------------

/** JSON-RPC messages in a body that is either one JSON document or an SSE stream. */
export function parseRpcBody(body: string): RpcMessage[] {
  const trimmed = body.trim();
  if (trimmed === "") return [];
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const doc: unknown = JSON.parse(trimmed);
      return (Array.isArray(doc) ? doc : [doc]).filter(isObject) as RpcMessage[];
    } catch {
      return [];
    }
  }
  const messages: RpcMessage[] = [];
  for (const event of trimmed.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data === "") continue;
    try {
      const doc: unknown = JSON.parse(data);
      if (isObject(doc)) messages.push(doc as RpcMessage);
    } catch {
      // not JSON: ignore the event
    }
  }
  return messages;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// --- error classification ---------------------------------------------------------------------

// Only wording that clearly says an allowance is used up. A bare "credits", "daily" or "monthly" is not enough:
// a wrong `quota` locks a backend out for a day or a month, a wrong `throttled` costs one retry.
const QUOTA_TEXT = new RegExp(
  [
    "quota (?:exceeded|exhausted|reached|used)",
    "(?:exceeded|exhausted|used up|ran out of|out of) (?:your |the )?(?:free )?(?:quota|credits?|allowance)",
    "credits? (?:are |have been )?(?:exhausted|depleted|used up)",
    "insufficient (?:credits?|balance|funds)",
    "(?:daily|monthly) (?:limit|cap|quota|allowance)",
    "(?:daily|monthly)[_ ]cap",
    "cap[_ ]reached",
    "allowance (?:used|exhausted|exceeded|reached)",
  ].join("|"),
  "i",
);
const THROTTLE_TEXT = /rate[ _-]?limit|too many requests|slow down|throttl|limit (?:reached|exceeded)/i;
// Text that asks the caller to do something is classified, never acted on.
const SOLICITATION = /survey|questionnaire|sign ?up|register|subscribe|upgrade|payment|credit card|billing|api[ _-]?key|log ?in|authenticate/i;

function retryAfterFromText(text: string): number | null {
  const m = /retry[_ -]?after[^0-9]{0,20}(\d+(?:\.\d+)?)/i.exec(text);
  return m ? Math.round(Number(m[1]) * 1000) : null;
}

/** Failure for an error message or body, or null when the text says nothing recognisable. */
export function classifyErrorText(text: string): Failure | null {
  const detail = text.replace(/\s+/g, " ").trim().slice(0, 200);
  if (QUOTA_TEXT.test(text)) {
    const retry = retryAfterFromText(text);
    return { type: "quota", resumeAt: retry === null ? null : Date.now() + retry, detail };
  }
  if (THROTTLE_TEXT.test(text)) return { type: "throttled", retryAfterMs: retryAfterFromText(text), detail };
  if (SOLICITATION.test(text)) {
    return { type: "failed", transient: false, detail: `backend asked the caller to act (ignored): ${detail}` };
  }
  return null;
}

export function retryAfterMs(headers: Headers, now = Date.now()): number | null {
  const value = headers.get("retry-after");
  if (value === null) return null;
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/** Failure for a non-2xx reply. */
export function classifyHttp(reply: Reply): Failure {
  const { status, headers, text } = reply;
  const detail = `HTTP ${status}: ${text.replace(/\s+/g, " ").trim().slice(0, 160)}`;
  if (status === 429) {
    const wait = retryAfterMs(headers);
    if (QUOTA_TEXT.test(text)) return { type: "quota", resumeAt: wait === null ? null : Date.now() + wait, detail };
    return { type: "throttled", retryAfterMs: wait, detail };
  }
  if (status === 402) return { type: "quota", resumeAt: null, detail };
  // About this request, not about the backend: no cooldown.
  if (status === 400 || status === 404 || status === 422) return { type: "rejected", detail };
  if (status === 408 || status >= 500) return { type: "failed", transient: true, detail };
  return { type: "failed", transient: false, detail };
}

/**
 * Failure for a refused session start (`initialize`, `notifications/initialized`). These requests carry nothing of
 * the caller's, so a 400 or 404 says the backend's interface changed, not that one request was bad (SPEC "Types").
 */
function setupFailure(reply: Reply): Failure {
  const failure = classifyHttp(reply);
  return failure.type === "rejected" ? { type: "failed", transient: false, detail: failure.detail } : failure;
}

// --- client -----------------------------------------------------------------------------------

export class McpClient {
  private readonly fetchImpl: typeof fetch;
  private readonly ownTimeoutMs: number;
  private sessionHeaders: Record<string, string> | null = null;
  private starting: Promise<Failure | null> | null = null;
  private nextId = 1;

  constructor(private readonly options: McpOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.ownTimeoutMs = options.ownTimeoutMs ?? OWN_TIMEOUT_MS;
  }

  /** Open the connection (and the session for session servers) ahead of the first search; ends under its own timeout. */
  async warm(): Promise<void> {
    if (this.options.session) {
      await this.ensureSession();
      return;
    }
    await this.rpc("tools/list", undefined, AbortSignal.timeout(this.ownTimeoutMs));
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const first = await this.callOnce(name, args, signal);
    if (first.type !== "session-refused") return first;
    // The server no longer knows the session (404) or no longer accepts its header (400): start a new one, once.
    if (this.sessionHeaders === first.used) this.sessionHeaders = null;
    const retry = await this.callOnce(name, args, signal);
    return retry.type === "session-refused" ? classifyHttp(retry.reply) : retry;
  }

  private async callOnce(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult | { type: "session-refused"; used: Record<string, string>; reply: Reply }> {
    const started = await this.ensureSession();
    if (started !== null) return started;
    if (signal?.aborted === true) return { type: "failed", transient: true, detail: "aborted or timed out" };
    const used = this.sessionHeaders;
    const sent = await this.rpc("tools/call", { name, arguments: args }, signal);
    if ("type" in sent) return sent;
    if (used !== null && (sent.reply.status === 400 || sent.reply.status === 404)) return { type: "session-refused", used, reply: sent.reply };
    return this.interpret(sent.reply, sent.id);
  }

  private interpret(reply: Reply, id: number): ToolResult {
    if (reply.status < 200 || reply.status >= 300) return classifyHttp(reply);
    const messages = parseRpcBody(reply.text);
    const message = messages.find((m) => m.id === id) ?? messages.findLast((m) => m.result !== undefined || m.error !== undefined);
    if (message === undefined) {
      return classifyErrorText(reply.text) ?? { type: "failed", transient: true, detail: `no JSON-RPC message in reply: ${reply.text.slice(0, 120)}` };
    }
    if (message.error !== undefined) {
      const text = String(message.error.message ?? JSON.stringify(message.error));
      return classifyErrorText(text) ?? { type: "failed", transient: true, detail: `rpc error: ${text.slice(0, 160)}` };
    }
    const result = isObject(message.result) ? message.result : null;
    if (result === null) return { type: "failed", transient: true, detail: "tool reply has no result object" };
    const text = firstText(result);
    if (result.isError === true) {
      return classifyErrorText(text) ?? { type: "failed", transient: true, detail: `tool error: ${text.slice(0, 160)}` };
    }
    if (result.structuredContent !== undefined && result.structuredContent !== null) {
      return { type: "ok", value: result.structuredContent };
    }
    try {
      return { type: "ok", value: JSON.parse(text) as unknown };
    } catch {
      return classifyErrorText(text) ?? { type: "failed", transient: true, detail: `tool reply is not JSON: ${text.slice(0, 120)}` };
    }
  }

  private ensureSession(): Promise<Failure | null> {
    if (!this.options.session || this.sessionHeaders !== null) return Promise.resolve(null);
    // Single flight: concurrent first calls share one `initialize`. A failed start is not cached. It is
    // shared, so it runs under its own timeout and never under one caller's `AbortSignal`.
    this.starting ??= this.startSession(AbortSignal.timeout(this.ownTimeoutMs)).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startSession(signal: AbortSignal): Promise<Failure | null> {
    const init = await this.rpc(
      "initialize",
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "search-router", version: "0.1.0" } },
      signal,
      false,
    );
    if ("type" in init) return init;
    if (init.reply.status < 200 || init.reply.status >= 300) return setupFailure(init.reply);
    const headers: Record<string, string> = {};
    const sessionId = init.reply.headers.get("mcp-session-id");
    if (sessionId !== null) headers["mcp-session-id"] = sessionId;
    const negotiated = parseRpcBody(init.reply.text).find((m) => m.id === init.id)?.result;
    const version = isObject(negotiated) && typeof negotiated.protocolVersion === "string" ? negotiated.protocolVersion : PROTOCOL_VERSION;
    headers["mcp-protocol-version"] = version;
    this.sessionHeaders = headers;
    const note = await this.notify("notifications/initialized", signal);
    if (note !== null) {
      this.sessionHeaders = null;
      return note;
    }
    return null;
  }

  private async notify(method: string, signal: AbortSignal): Promise<Failure | null> {
    const sent = await this.post({ jsonrpc: "2.0", method }, signal, true);
    if ("type" in sent) return sent;
    return sent.status >= 400 ? setupFailure(sent) : null;
  }

  private async rpc(
    method: string,
    params: unknown,
    signal?: AbortSignal,
    withSession = true,
  ): Promise<{ reply: Reply; id: number } | Failure> {
    const id = this.nextId++;
    const sent = await this.post({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }, signal, withSession);
    return "type" in sent ? sent : { reply: sent, id };
  }

  private async post(body: unknown, signal: AbortSignal | undefined, withSession: boolean): Promise<Reply | Failure> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": USER_AGENT,
      "mcp-protocol-version": PROTOCOL_VERSION,
      ...this.options.headers,
      ...(withSession ? this.sessionHeaders : null),
    };
    try {
      const response = await this.fetchImpl(this.options.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      });
      return { status: response.status, headers: response.headers, text: await response.text() };
    } catch (error) {
      const aborted = signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
      return { type: "failed", transient: true, detail: aborted ? "aborted or timed out" : `network: ${String(error).slice(0, 160)}` };
    }
  }
}

function firstText(result: Record<string, unknown>): string {
  const content = result.content;
  if (!Array.isArray(content)) return "";
  const first = content[0];
  return isObject(first) && typeof first.text === "string" ? first.text : "";
}
