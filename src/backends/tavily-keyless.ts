// Tavily through its keyless MCP endpoint (per-IP allowance, no key).
// Docs: https://docs.tavily.com/documentation/mcp (remote MCP server). Search arguments follow
// https://docs.tavily.com/documentation/api-reference/endpoint/search (read 2026-11-17).
// Call shape measured 2026-11-17: stateless `tools/call` of `tavily_search` with header
// `X-Tavily-Access-Mode: keyless`. At the per-IP cap the server answers `isError: false` with
// `{code: "monthly_cap_reached…", message, next_actions, retry_after_seconds}`: that is `quota`.
// Unverified: the shape of a successful result (the measuring address was at its cap); it is
// assumed to match the REST `results[]` shape. Budget `unknown`.
import type { Backend, Failure, Outcome } from "../outcome.ts";
import { QUALITY } from "./quality.ts";
import { makeHits } from "./hit.ts";
import { McpClient } from "./mcp.ts";
import { parseTavilyResults, tavilyArgs } from "./tavily-shared.ts";

export const MCP_URL = "https://mcp.tavily.com/mcp/";
export const MCP_HEADERS: Readonly<Record<string, string>> = { "x-tavily-access-mode": "keyless" };
const RATE_CODE = /rate[_-]?limit|too[_-]?many|throttl/i;
const CAP_CODE = /cap|quota|limit|exhaust/i;

/** A structured error in an `isError: false` reply (the cap or rate-limit notice), or null when the value has no `code`. */
export function tavilyNotice(value: unknown, now: number): Failure | null {
  if (typeof value !== "object" || value === null) return null;
  const { code, message, retry_after_seconds: retry } = value as Record<string, unknown>;
  if (typeof code !== "string") return null;
  const detail = `${code}: ${typeof message === "string" ? message : ""}`.replace(/\s+/g, " ").trim().slice(0, 200);
  const retryMs = typeof retry === "number" && Number.isFinite(retry) && retry > 0 ? retry * 1000 : null;
  if (RATE_CODE.test(code)) {
    return { type: "throttled", retryAfterMs: retryMs, detail };
  }
  if (CAP_CODE.test(code)) {
    return { type: "quota", resumeAt: retryMs === null ? null : now + retryMs, detail };
  }
  return { type: "failed", transient: true, detail };
}

export function createTavilyKeyless(
  client: McpClient = new McpClient({ url: MCP_URL, session: false, headers: MCP_HEADERS }),
  clock: () => number = Date.now,
): Backend {
  return {
    id: "tavily-keyless",
    family: "tavily",
    specialties: [],
    general: true,
    semanticOnly: false,
    quality: QUALITY["tavily-keyless"],
    budget: { type: "unknown" },
    costOf: () => 1,
    enabled: () => true,
    warm: () => client.warm(),
    async search(req, signal): Promise<Outcome> {
      const reply = await client.callTool("tavily_search", tavilyArgs(req), signal);
      if (reply.type !== "ok") return reply;
      const notice = tavilyNotice(reply.value, clock());
      if (notice !== null) return notice;
      const raw = parseTavilyResults(reply.value, req.maxResults);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "tavily-keyless", req.maxResults, req.site);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
