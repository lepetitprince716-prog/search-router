// The agent view of a page read (SPEC "Backends", reading a page): made at the edge from the full response.
import type { ReadResponse, ReadWarning } from "./read.ts";

export interface AgentReadView {
  verdict: ReadResponse["verdict"];
  url: string;
  title?: string;
  text?: string;
  excerpt?: true;
  truncated?: true;
  warnings?: ReadWarning[];
  /** Only when unreadable: which readers were tried and how each ended. */
  asked?: Record<string, string>;
  cached?: true;
}

/** `url` is the address that was asked for: an unreadable answer has no page to take it from. */
export function readView(response: ReadResponse, url: string): AgentReadView {
  const { page } = response;
  const warnings = response.warnings.length === 0 ? {} : { warnings: response.warnings };
  if (page === null) {
    return { verdict: response.verdict, url, ...warnings, asked: Object.fromEntries(response.asked.map((a) => [a.backend, a.outcome])) };
  }
  return {
    verdict: response.verdict,
    url: page.url,
    ...(page.title === null ? {} : { title: page.title }),
    text: page.text,
    ...(page.excerpt ? { excerpt: true as const } : {}),
    ...(page.truncated ? { truncated: true as const } : {}),
    ...warnings,
    ...(response.cached === undefined ? {} : { cached: true as const }),
  };
}
