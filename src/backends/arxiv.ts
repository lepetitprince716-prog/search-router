// arXiv API (Atom XML); first choice for `paper` queries.
// Docs: https://info.arxiv.org/help/api/user-manual.html (no key; asks for one request per three seconds).
// Shared addresses often get HTTP 429: that is `throttled`.
// Call shape: GET https://export.arxiv.org/api/query?search_query=all:t1 AND all:t2&max_results=N
// [&sortBy=relevance]; a date floor is `submittedDate:[YYYYMMDDHHMM TO YYYYMMDDHHMM]`.
import type { Backend, Failure, Outcome, SearchRequest } from "../outcome.ts";
import { makeHits, type RawHit } from "./hit.ts";
import { fetchText } from "./http.ts";
import { onSite } from "./site.ts";

const ENDPOINT = "https://export.arxiv.org/api/query";
const MAX_TERMS = 12;
// Words that rarely appear in an abstract and would make an AND query return nothing.
const FILLER = new Set(["a", "an", "the", "of", "on", "in", "to", "for", "and", "or", "is", "are", "with", "paper", "papers", "study", "about"]);

/** `all:` terms joined with AND; quoted phrases stay phrases. */
export function arxivSearchQuery(query: string, after: string | null): string {
  const clauses: string[] = [];
  const rest = query.replace(/["“]([^"”]+)["”]/g, (_, phrase: string) => {
    clauses.push(`all:"${phrase.trim().replace(/\s+/g, " ")}"`);
    return " ";
  });
  const words = rest.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 0);
  const terms = words.filter((w) => !FILLER.has(w));
  for (const term of (terms.length > 0 ? terms : words).slice(0, MAX_TERMS)) clauses.push(`all:${term}`);
  if (after !== null) clauses.push(`submittedDate:[${after.replaceAll("-", "")}0000 TO 209912312359]`);
  return clauses.join(" AND ");
}

export function arxivUrl(req: SearchRequest): string {
  const params = new URLSearchParams({
    search_query: arxivSearchQuery(req.query, req.after),
    max_results: String(Math.min(req.maxResults * 2, 50)),
    sortBy: "relevance",
  });
  return `${ENDPOINT}?${params}`;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    const entity = name.toLowerCase();
    if (entity.startsWith("#")) {
      const cp = entity.startsWith("#x") ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    }
    return ENTITIES[entity] ?? whole;
  });
}

function tag(xml: string, name: string): string {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml);
  return match === null ? "" : decode(match[1]!.replace(/<!\[CDATA\[|\]\]>/g, "")).replace(/\s+/g, " ").trim();
}

/** Entries of an Atom feed; a `Failure` when arXiv answered with its in-band error entry; null when it is not a feed. */
export function parseArxivFeed(xml: string, site: string | null): RawHit[] | Failure | null {
  if (!/<feed[\s>]/.test(xml)) return null;
  const raws: RawHit[] = [];
  for (const match of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const entry = match[1]!;
    const id = tag(entry, "id");
    if (id.includes("/api/errors")) {
      return { type: "rejected", detail: `arxiv error: ${tag(entry, "summary").slice(0, 160)}` };
    }
    raws.push({ title: tag(entry, "title"), url: id.replace(/^http:/, "https:"), snippet: tag(entry, "summary"), date: tag(entry, "published") });
  }
  return onSite(raws, site);
}

export function createArxiv(fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "arxiv",
    family: "arxiv",
    specialties: ["paper"],
    general: false,
    semanticOnly: false,
    quality: null,
    budget: { type: "unmetered" },
    costOf: () => 1,
    enabled: () => true,
    async search(req, signal): Promise<Outcome> {
      const reply = await fetchText(arxivUrl(req), { fetchImpl, signal, headers: { accept: "application/atom+xml" } });
      if (reply.type !== "ok") return reply;
      const parsed = parseArxivFeed(reply.text, req.site);
      if (parsed === null) return { type: "failed", transient: true, detail: "reply is not an Atom feed" };
      if (!Array.isArray(parsed)) return parsed;
      const hits = makeHits(parsed, "arxiv", req.maxResults);
      return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
    },
  };
}
