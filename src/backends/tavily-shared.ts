import type { SearchRequest } from "../outcome.ts";
import { objectsIn, type RawHit } from "./hit.ts";

// Request arguments and result shape shared by Tavily's keyless MCP tool and its keyed REST API.

const MAX_QUERY_CHARS = 400;

export function tavilyArgs(req: SearchRequest): Record<string, unknown> {
  const args: Record<string, unknown> = {
    query: req.query.slice(0, MAX_QUERY_CHARS),
    max_results: req.maxResults,
    include_published_date: true,
  };
  if (req.after !== null) args.start_date = req.after;
  if (req.site !== null) args.include_domains = [req.site];
  // `exact_match` only applies to a quoted phrase.
  if (/"[^"]+"/.test(req.query)) args.exact_match = true;
  return args;
}

export function parseTavilyResults(value: unknown, limit: number): RawHit[] | null {
  const results = (value as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return null;
  return objectsIn(results).slice(0, limit * 2).map((item) => ({
    title: item.title,
    url: item.url,
    snippet: item.content,
    date: item.published_date,
  }));
}
