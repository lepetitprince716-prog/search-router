// HTTP handling for the background process. Every request carries the token; the body of `/search` and `/read`
// is parsed here once, the same way the MCP tools parse theirs, and the answers are the objects the in-process path produces.
import { timingSafeEqual } from "node:crypto";
import { parseSearchRequest } from "../query/request.ts";
import { parseReadRequest } from "../read/request.ts";
import type { Answerer } from "../runtime/runtime.ts";

export const TOKEN_HEADER = "x-search-router-token";

export interface Health {
  pid: number;
  build: string;
  startedAt: number;
  requests: number;
  /** Lines this process has written to its log since it started. Absent from a process without a log, and from one older than the log. */
  logLines?: number;
}

export interface HandlerOptions {
  answerer: Answerer;
  token: string;
  pid: number;
  build: string;
  startedAt: number;
  /** Lines written to the log so far. Leave out when the process has no log. */
  logLines?(): number;
  /** A `/search` or `/read` request begins; the returned function is called when its answer is ready. */
  onRequest(): () => void;
  /** Called after the `/stop` answer was handed over. */
  onStop(): void;
}

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

const failure = (status: number, error: string): Response => json(status, { error });

function tokenMatches(given: string | null, token: string): boolean {
  if (given === null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function bodyObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const NO_CACHE_ERROR = "noCache must be true or false";

/** `noCache` is optional; anything but a boolean is refused (null). */
function noCacheOf(body: Record<string, unknown>): boolean | null {
  const value = body.noCache ?? false;
  return typeof value === "boolean" ? value : null;
}

export function createHandler(options: HandlerOptions): (request: Request) => Promise<Response> {
  let requests = 0;

  async function search(request: Request): Promise<Response> {
    const body = await bodyObject(request);
    if (body === null) return failure(400, "the body must be a JSON object");
    const parsed = parseSearchRequest(body);
    if (!parsed.ok) return failure(400, parsed.error);
    const noCache = noCacheOf(body);
    if (noCache === null) return failure(400, NO_CACHE_ERROR);
    return json(200, await options.answerer.search(parsed.request, { noCache }));
  }

  async function read(request: Request): Promise<Response> {
    const body = await bodyObject(request);
    if (body === null) return failure(400, "the body must be a JSON object");
    const parsed = parseReadRequest({ url: body.url, maxChars: body.maxChars });
    if (!parsed.ok) return failure(400, parsed.error);
    const noCache = noCacheOf(body);
    if (noCache === null) return failure(400, NO_CACHE_ERROR);
    return json(200, await options.answerer.read(parsed.url, parsed.maxChars, { noCache }));
  }

  return async (request) => {
    if (!tokenMatches(request.headers.get(TOKEN_HEADER), options.token)) return failure(401, "missing or wrong token");
    const { pathname } = new URL(request.url);
    if (pathname === "/health") {
      if (request.method !== "GET") return failure(405, "GET only");
      const health: Health = { pid: options.pid, build: options.build, startedAt: options.startedAt, requests };
      if (options.logLines !== undefined) health.logLines = options.logLines();
      return json(200, health);
    }
    if (pathname !== "/search" && pathname !== "/read" && pathname !== "/stop") return failure(404, "not found");
    if (request.method !== "POST") return failure(405, "POST only");
    if (pathname === "/stop") {
      options.onStop();
      return json(200, { stopping: true });
    }
    const done = options.onRequest();
    requests++;
    try {
      return await (pathname === "/search" ? search(request) : read(request));
    } catch (error) {
      return failure(500, `${pathname.slice(1)} failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
    } finally {
      done();
    }
  };
}
