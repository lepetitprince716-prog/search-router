import { MAX_COOLDOWN_MS, type Failure } from "../outcome.ts";

// Minimal MCP-over-HTTP client (JSON-RPC 2.0 by POST). Responses are JSON or an SSE stream.
// Stateless servers take `tools/call` directly; session servers need `initialize` first.

export const USER_AGENT = "search-router/0.1.0";
export const PROTOCOL_VERSION = "2025-06-18";

export type ToolResult = { type: "ok"; value: unknown } | Failure;

export interface McpOptions {
  url: string;
  headers?: Readonly<Record<string, string>>;
  /** Complete the initialization handshake and keep the session id before the first call. */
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

const EXHAUSTED = "(?:exceeded|exhausted|reached|depleted|used up)";

function exhaustionOf(allowance: string): RegExp {
  return new RegExp(
    `\\b(?:${allowance} (?:is |are |has been |have been )?${EXHAUSTED}|` +
      `(?:${EXHAUSTED}|ran out of|out of) (?:your |the )?(?:free )?${allowance})\\b`,
    "i",
  );
}

// Text and machine codes share the same rules once whitespace, hyphens and underscores are spaces.
const PERIOD_QUOTA_TEXT = exhaustionOf("(?:daily|monthly) (?:limit|cap|quota|allowance)");
const QUOTA_TEXT = exhaustionOf("(?:quota|credits?|allowance)");
const LOW_BALANCE_TEXT = /\binsufficient (?:credits?|balance|funds)\b/i;
const SHORT_QUOTA_TEXT = new RegExp(
  `\\b(?:per (?:second|minute) (?:quota|allowance)|(?:quota|allowance) (?:${EXHAUSTED} )?(?:per|for this) (?:second|minute))\\b`,
  "i",
);
const THROTTLE_TEXT = /rate ?limit|too many requests|slow down|throttl|limit (?:reached|exceeded)/i;

function limitFromWords(words: string): "quota" | "throttled" | null {
  // Mentioning a daily/monthly limit is not the same as exhausting it.
  if (PERIOD_QUOTA_TEXT.test(words) || LOW_BALANCE_TEXT.test(words)) return "quota";
  if (QUOTA_TEXT.test(words)) return SHORT_QUOTA_TEXT.test(words) ? "throttled" : "quota";
  return THROTTLE_TEXT.test(words) ? "throttled" : null;
}

// Require a request or requirement about access, billing or a survey, not a backend verb (e.g. "register handler").
const SOLICITATION = new RegExp(`\\b(?:${[
  "(?:please|you (?:must|need to)) (?:sign ?up|log ?in|register|subscribe|upgrade|authenticate)",
  "(?:sign ?up|log ?in|register|subscribe|authenticate) to (?:access|continue|proceed|search|use)",
  "(?:sign ?up|register) for (?:an?|a free) (?:account|api ?key)",
  "(?:create|register) (?:an?|your|a new) account",
  "upgrade (?:your (?:plan|account|subscription)|to (?:a |the )?(?:paid|premium|pro) plan)",
  "(?:account|sign ?up|log ?in|registration|authentication|subscription|payment|billing(?: setup)?|credit card|api ?key) (?:is )?required",
  "(?:enable|set up) billing",
  "(?:add|enter|provide|update) (?:an? |your |a valid )?(?:credit card|payment method|billing (?:details|information)|api ?key)",
  "(?:take|complete|answer) (?:our |the |this |a )?(?:survey|questionnaire)",
].join("|")})\\b`, "i");

const RETRY_UNIT_MS = new Map([
  ["ms", 1], ["millisecond", 1], ["milliseconds", 1],
  ["s", 1000], ["sec", 1000], ["secs", 1000], ["second", 1000], ["seconds", 1000],
  ["m", 60_000], ["min", 60_000], ["mins", 60_000], ["minute", 60_000], ["minutes", 60_000],
  ["h", 3_600_000], ["hour", 3_600_000], ["hours", 3_600_000],
  ["d", 86_400_000], ["day", 86_400_000], ["days", 86_400_000],
]);
const RETRY_HINT = /\bretry[ _-]?after(?:[_-]?([a-z]+))?["']?(?:\s*[:=]\s*|\s+)["']?(\d+(?:\.\d+)?)/i;
const RETRY_NUMBER_END = /^\s*(?:$|["';!?)\]}]|,(?!\s*\d)|\.(?=\s|$))/;

function retryAfterFromText(text: string): number | null {
  const match = RETRY_HINT.exec(text);
  if (match === null) return null;
  const rest = text.slice(match.index + match[0].length);
  const followingUnit = /^\s*([a-z]+)\b/i.exec(rest)?.[1];
  // A bare number is seconds, but must end there rather than be the start of a date or another token.
  if (followingUnit === undefined && !RETRY_NUMBER_END.test(rest)) return null;
  const keyUnit = match[1];
  const unit = followingUnit ?? keyUnit;
  const multiplier = unit === undefined ? 1000 : RETRY_UNIT_MS.get(unit.toLowerCase());
  if (multiplier === undefined) return null;
  if (keyUnit !== undefined && followingUnit !== undefined && RETRY_UNIT_MS.get(keyUnit.toLowerCase()) !== multiplier) return null;
  return Math.min(Math.round(Number(match[2]) * multiplier), MAX_COOLDOWN_MS);
}

/** Failure for an error message or body, or null when the text says nothing recognisable. */
export function classifyErrorText(text: string, now = Date.now()): Failure | null {
  const detail = text.replace(/\s+/g, " ").trim().slice(0, 200);
  const words = text.replace(/[\s_-]+/g, " ");
  const limit = limitFromWords(words);
  if (limit !== null) {
    const retry = retryAfterFromText(text);
    return limit === "quota"
      ? { type: "quota", resumeAt: retry === null ? null : now + retry, detail }
      : { type: "throttled", retryAfterMs: retry, detail };
  }
  if (SOLICITATION.test(words)) {
    return { type: "failed", transient: false, detail: `backend asked the caller to act (ignored): ${detail}` };
  }
  return null;
}

// The GMT forms (IMF-fixdate and RFC 850), and the old asctime form with implicit GMT.
const HTTP_DATE_GMT = /^(?:[a-z]{3}, \d{2} [a-z]{3} \d{4}|[a-z]+, \d{2}-[a-z]{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/i;
const HTTP_DATE_ASCTIME = /^[a-z]{3} [a-z]{3} (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/i;

export function retryAfterMs(headers: Headers, now = Date.now()): number | null {
  const value = headers.get("retry-after")?.trim() ?? null;
  if (value === null) return null;
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, MAX_COOLDOWN_MS);
  const date = HTTP_DATE_GMT.test(value) ? Date.parse(value) : HTTP_DATE_ASCTIME.test(value) ? Date.parse(`${value} GMT`) : NaN;
  return Number.isNaN(date) ? null : Math.min(Math.max(0, date - now), MAX_COOLDOWN_MS);
}

/** Failure for a non-2xx reply. */
export function classifyHttp(reply: Reply): Failure {
  const { status, headers, text } = reply;
  const detail = `HTTP ${status}: ${text.replace(/\s+/g, " ").trim().slice(0, 160)}`;
  if (status === 429) {
    const now = Date.now();
    const wait = retryAfterMs(headers, now);
    if (limitFromWords(text.replace(/[\s_-]+/g, " ")) === "quota") {
      return { type: "quota", resumeAt: wait === null ? null : now + wait, detail };
    }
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
    // Another caller can invalidate a session between ensureSession resolving and this continuation.
    do {
      const started = await this.ensureSession();
      if (started !== null) return started;
    } while (this.options.session && (this.starting !== null || this.sessionHeaders === null));
    if (signal?.aborted === true) return { type: "failed", transient: true, detail: "aborted or timed out" };
    const used = this.sessionHeaders;
    const sent = await this.rpc("tools/call", { name, arguments: args }, signal, used);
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
    if (this.starting !== null) return this.starting;
    if (!this.options.session || this.sessionHeaders !== null) return Promise.resolve(null);
    // Concurrent calls share the full handshake, under its own timeout. A failed start is not cached.
    this.starting = this.startSession(AbortSignal.timeout(this.ownTimeoutMs)).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startSession(signal: AbortSignal): Promise<Failure | null> {
    const init = await this.rpc(
      "initialize",
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "search-router", version: "0.1.0" } },
      signal,
    );
    if ("type" in init) return init;
    if (init.reply.status < 200 || init.reply.status >= 300) return setupFailure(init.reply);
    const headers: Record<string, string> = {};
    const sessionId = init.reply.headers.get("mcp-session-id");
    if (sessionId !== null) headers["mcp-session-id"] = sessionId;
    const negotiated = parseRpcBody(init.reply.text).find((m) => m.id === init.id)?.result;
    const version = isObject(negotiated) && typeof negotiated.protocolVersion === "string" ? negotiated.protocolVersion : PROTOCOL_VERSION;
    headers["mcp-protocol-version"] = version;
    const note = await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, signal, headers);
    if ("type" in note) return note;
    if (note.status >= 400) return setupFailure(note);
    this.sessionHeaders = headers;
    return null;
  }

  private async rpc(
    method: string,
    params: unknown,
    signal?: AbortSignal,
    sessionHeaders: Readonly<Record<string, string>> | null = null,
  ): Promise<{ reply: Reply; id: number } | Failure> {
    const id = this.nextId++;
    const sent = await this.post({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }, signal, sessionHeaders);
    return "type" in sent ? sent : { reply: sent, id };
  }

  private async post(body: unknown, signal: AbortSignal | undefined, sessionHeaders: Readonly<Record<string, string>> | null): Promise<Reply | Failure> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": USER_AGENT,
      "mcp-protocol-version": PROTOCOL_VERSION,
      ...this.options.headers,
      ...sessionHeaders,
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
