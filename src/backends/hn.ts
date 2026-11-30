// Hacker News through the Algolia search API; first choice for `discussion` queries only.
// Docs: https://hn.algolia.com/api (no key; the service documents a per-IP hourly limit, so budget `unmetered`).
// Call shape: GET /api/v1/search?query&tags=story&hitsPerPage[&numericFilters=created_at_i>epoch].
import type { Backend, Outcome, SearchRequest } from "../outcome.ts";
import { makeHits, objectsIn, truncate, type RawHit } from "./hit.ts";
import { fetchJson, warmConnection } from "./http.ts";
import { matchesSite } from "./site.ts";

const ENDPOINT = "https://hn.algolia.com/api/v1/search";
const MAX_QUERY_CHARS = 400;

// The index requires every word to match (measured 2026-11-17: "is htmx worth it hacker news opinions"
// found nothing, "htmx" found stories), so filler and words that only state the intent are dropped.
const FILLER = new Set([
  ...["a", "an", "the", "is", "are", "was", "were", "be", "it", "its", "this", "that", "of", "on", "in", "to", "for", "and", "or", "with", "about"],
  ...["what", "how", "why", "do", "does", "should", "i", "my", "any", "anyone", "people", "think", "thoughts", "opinion", "opinions"],
  ...["worth", "good", "best", "experience", "experiences", "recommend", "recommendation", "recommendations", "discussion", "discussions"],
  ...["hacker", "news", "hn", "reddit", "forum", "forums", "tried", "used", "using", "vs", "versus"],
]);

/** The query without filler words; the original when nothing else would be left. Quoted phrases stay. */
export function hnSearchText(query: string): string {
  const parts = query.match(/"[^"]+"|\S+/g) ?? [];
  const kept = parts.filter((part) => part.startsWith('"') || !FILLER.has(part.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")));
  return (kept.length > 0 ? kept : parts).join(" ");
}

export function hnUrl(req: SearchRequest): string {
  const params = new URLSearchParams({ query: truncate(hnSearchText(req.query), MAX_QUERY_CHARS), tags: "story", hitsPerPage: String(req.maxResults * 2) });
  if (req.after !== null) params.set("numericFilters", `created_at_i>${Math.floor(Date.parse(`${req.after}T00:00:00Z`) / 1000)}`);
  return `${ENDPOINT}?${params}`;
}

/** Hits link to the HN discussion; the story's own link goes into the snippet. */
export function parseHnResults(value: unknown, limit: number, site: string | null): RawHit[] | null {
  const hits = (value as { hits?: unknown } | null)?.hits;
  if (!Array.isArray(hits)) return null;
  const out: RawHit[] = [];
  for (const item of objectsIn(hits)) {
    if (typeof item.objectID !== "string") continue;
    const itemUrl = `https://news.ycombinator.com/item?id=${item.objectID}`;
    const matchesItem = site === null || matchesSite(itemUrl, site);
    const matchesStory = site !== null && matchesSite(item.url, site);
    if (!matchesItem && !matchesStory) continue;
    const useStoryUrl = !matchesItem && matchesStory && typeof item.url === "string";
    const link = useStoryUrl ? ` HN: ${itemUrl}` : typeof item.url === "string" && item.url !== "" ? ` Link: ${item.url}` : "";
    const text = typeof item.story_text === "string" ? ` ${item.story_text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()}` : "";
    out.push({
      title: item.title,
      url: useStoryUrl ? item.url : itemUrl,
      snippet: `${Number(item.points) || 0} points, ${Number(item.num_comments) || 0} comments.${link}${text}`,
      date: item.created_at,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function createHn(fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "hn",
    family: "hn",
    specialties: ["discussion"],
    general: false,
    semanticOnly: false,
    quality: null,
    budget: { type: "unmetered" },
    costOf: () => 1,
    enabled: () => true,
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async search(req, signal): Promise<Outcome> {
      const reply = await fetchJson(hnUrl(req), { fetchImpl, signal });
      if (reply.type !== "ok") return reply;
      const raw = parseHnResults(reply.value, req.maxResults, req.site);
      if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
      const hits = makeHits(raw, "hn", req.maxResults);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
