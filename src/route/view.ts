// The agent view of a search (SPEC "Response"): what an agent gets by default, made at the edge (the MCP tool result,
// the CLI's printing) from the full response, which stays the shape of the in-process path and the background process.
import type { BackendId, Outcome, SearchResponse, SkipReason, Warning } from "../outcome.ts";

/** Snippets in the agent view are cut to this many characters, at a word where there is one. */
export const VIEW_SNIPPET = 320;

export interface AgentSearchView {
  verdict: SearchResponse["verdict"];
  hits: { title: string; url: string; snippet: string; date?: string }[];
  asked: Record<BackendId, Outcome["type"] | "aborted">;
  /** Only when nothing was found: then what was not searched matters. */
  skipped?: Record<BackendId, SkipReason>;
  /** Without `snippet_only`, which the tool description states once. */
  warnings?: Warning[];
  cached?: true;
}

/** Cut to at most `max` characters, at the last space in the final 40% when there is one, with an ellipsis. */
export function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space >= max * 0.6 ? head.slice(0, space) : head).trimEnd()}…`;
}

export function searchView(response: SearchResponse): AgentSearchView {
  const warnings = response.warnings.filter((w) => w !== "snippet_only");
  const skipped = response.verdict === "not_found_in_asked" ? response.coverage.skipped : [];
  return {
    verdict: response.verdict,
    hits: response.hits.map((h) => ({
      title: h.title,
      url: h.url,
      snippet: cutAtWord(h.snippet, VIEW_SNIPPET),
      ...(h.date === null ? {} : { date: h.date }),
    })),
    asked: Object.fromEntries(response.coverage.asked.map((a) => [a.backend, a.outcome])),
    ...(skipped.length === 0 ? {} : { skipped: Object.fromEntries(skipped.map((s) => [s.backend, s.reason])) }),
    ...(warnings.length === 0 ? {} : { warnings }),
    ...(response.cached === undefined ? {} : { cached: true as const }),
  };
}
