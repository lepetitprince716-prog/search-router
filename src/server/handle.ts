// JSON-RPC 2.0 dispatch for the MCP stdio server. Pure apart from the injected tool dependencies.
import { callTool, isToolName, TOOLS, type ToolDeps } from "./tools.ts";

export type RpcId = string | number | null;

export type RpcResponse =
  | { jsonrpc: "2.0"; id: RpcId; result: unknown }
  | { jsonrpc: "2.0"; id: RpcId; error: { code: number; message: string } };

export const SERVER_NAME = "search-router";
export const SERVER_VERSION = "0.1.0";
export const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function error(id: RpcId, code: number, message: string): RpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function result(id: RpcId, value: unknown): RpcResponse {
  return { jsonrpc: "2.0", id, result: value };
}

type Message =
  | { kind: "request"; id: string | number; method: string; params: unknown }
  | { kind: "notification"; method: string }
  | { kind: "ignored" }
  | { kind: "invalid"; id: RpcId };

/** A message is a request (has an id), a notification (none), or a response to us (ignored). */
function parseMessage(value: unknown): Message {
  if (!isObject(value) || value.jsonrpc !== "2.0") return { kind: "invalid", id: null };
  const hasId = "id" in value;
  const id = value.id;
  if (hasId && typeof id !== "string" && typeof id !== "number") return { kind: "invalid", id: null };
  if (typeof value.method !== "string") {
    return hasId && ("result" in value || "error" in value) ? { kind: "ignored" } : { kind: "invalid", id: hasId ? (id as RpcId) : null };
  }
  return hasId ? { kind: "request", id: id as string | number, method: value.method, params: value.params } : { kind: "notification", method: value.method };
}

function initialize(id: string | number, params: unknown): RpcResponse {
  if (!isObject(params) || typeof params.protocolVersion !== "string") return error(id, INVALID_PARAMS, "initialize needs params.protocolVersion");
  const asked = params.protocolVersion;
  const version = (SUPPORTED_PROTOCOLS as readonly string[]).includes(asked) ? asked : SUPPORTED_PROTOCOLS[0];
  return result(id, {
    protocolVersion: version,
    capabilities: { tools: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
  });
}

async function toolsCall(id: string | number, params: unknown, deps: ToolDeps): Promise<RpcResponse> {
  if (!isObject(params) || typeof params.name !== "string") return error(id, INVALID_PARAMS, "tools/call needs params.name");
  if (!isToolName(params.name)) return error(id, INVALID_PARAMS, `unknown tool "${params.name}"`);
  const args = params.arguments ?? {};
  if (!isObject(args)) return error(id, INVALID_PARAMS, "params.arguments must be an object");
  return result(id, await callTool(params.name, args, deps));
}

/** One decoded JSON value in, the reply out. Notifications and stray responses get no reply (`null`). */
export async function handleMessage(value: unknown, deps: ToolDeps): Promise<RpcResponse | null> {
  const message = parseMessage(value);
  switch (message.kind) {
    case "invalid":
      return error(message.id, INVALID_REQUEST, "not a JSON-RPC 2.0 request");
    case "ignored":
    case "notification":
      return null;
    case "request":
      break;
  }
  const { id, method, params } = message;
  switch (method) {
    case "initialize":
      return initialize(id, params);
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, { tools: TOOLS });
    case "tools/call":
      return toolsCall(id, params, deps);
    default:
      return error(id, METHOD_NOT_FOUND, `method "${method}" not found`);
  }
}

export function parseErrorResponse(): RpcResponse {
  return error(null, PARSE_ERROR, "parse error");
}
