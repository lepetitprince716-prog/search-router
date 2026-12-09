// You.com search through its keyless MCP endpoint.
// Docs: https://docs.you.com (MCP server, free profile); free allowance 100 queries a day.
// Call shape measured 2026-11-17: stateless `tools/call` (no `initialize`), tool `you-search`.
// `extraction: "highlights"` (the tool's own default, read from `tools/list` on 2026-11-17) returns query-relevant passages
// in `contents.highlights`; `"none"` returns the short `description` only; `"full_page"` bills separately and is not used.
import type { Backend, Outcome, SearchRequest } from "../outcome.ts";
import { QUALITY } from "./quality.ts";
import { makeHits, objectsIn, truncate, type RawHit } from "./hit.ts";
import { McpClient } from "./mcp.ts";

export const MCP_URL = "https://api.you.com/mcp?profile=free";
const DAILY_LIMIT = 100;
const MAX_QUERY_CHARS = 400;

export function youQuery(req: SearchRequest): string {
  const suffix = req.site === null ? "" : ` site:${req.site}`;
  const room = MAX_QUERY_CHARS - suffix.length;
  // If a domain cannot fit at all, makeHits still applies the site filter locally.
  if (room <= 0) return truncate(req.query, MAX_QUERY_CHARS);
  return truncate(req.query, room) + suffix;
}

/** `freshness` accepts a range `YYYY-MM-DDtoYYYY-MM-DD`. */
export function youFreshness(after: string | null, today: string): string | null {
  if (after === null) return null;
  return `${after > today ? today : after}to${today}`;
}

/** What the snippet is made of: the description, then the page passages that answer the query (`highlights`; the old `snippets` field when there are none). */
function passagesOf(item: Record<string, unknown>): string {
  const contents = item.contents;
  const highlights = typeof contents === "object" && contents !== null ? (contents as { highlights?: unknown }).highlights : undefined;
  const found = Array.isArray(highlights) && highlights.length > 0 ? highlights : Array.isArray(item.snippets) ? item.snippets : [];
  const description = typeof item.description === "string" ? item.description.trim() : "";
  // A passage that repeats the description is not repeated.
  const passages = found.filter((p): p is string => typeof p === "string" && p.trim() !== "" && (description === "" || !p.includes(description)));
  return [description, ...passages].filter((p) => p !== "").join(" ");
}

export function parseYouResults(value: unknown, limit: number): RawHit[] | null {
  const results = (value as { results?: { web?: unknown } } | null)?.results;
  if (results === undefined || results === null || typeof results !== "object") return null;
  const web = results.web;
  if (web === undefined) return [];
  if (!Array.isArray(web)) return null;
  return objectsIn(web).slice(0, limit * 2).map((item) => ({
    title: item.title,
    url: item.url,
    snippet: passagesOf(item),
    date: item.page_age,
  }));
}

export function createYou(client: McpClient = new McpClient({ url: MCP_URL, session: false }), clock: () => Date = () => new Date()): Backend {
  return {
    id: "you",
    family: "you",
    specialties: [],
    general: true,
    semanticOnly: false,
    quality: QUALITY.you,
    budget: { type: "daily", limit: DAILY_LIMIT },
    costOf: () => 1,
    enabled: () => true,
    warm: () => client.warm(),
    async search(req, signal): Promise<Outcome> {
      const args: Record<string, unknown> = {
        query: youQuery(req),
        count: req.maxResults,
        extraction: "highlights",
      };
      const freshness = youFreshness(req.after, clock().toISOString().slice(0, 10));
      if (freshness !== null) args.freshness = freshness;

      const reply = await client.callTool("you-search", args, signal);
      if (reply.type !== "ok") return reply;
      const raw = parseYouResults(reply.value, req.maxResults);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "you", req.maxResults, req.site);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
