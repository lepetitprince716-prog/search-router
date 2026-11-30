import { MAX_TITLE, truncate } from "../backends/hit.ts";
import { MAX_SNIPPET, type Hit } from "../outcome.ts";
import { neutralize, neutralizeWithin, scanInjection } from "./injection.ts";
import { listedHost, spamVerdict } from "./spam.ts";

export interface ScreenedHits {
  hits: Hit[];
  /** Hits dropped as spam or as a near-duplicate copy of another kept hit. */
  filteredSpam: number;
  /** Indexes into `hits` of those whose title or snippet was rewritten: an instruction removed or a spoofed delimiter defanged. */
  neutralized: number[];
  /** Indexes into `hits` of those that look like injection without certainty: for a decision model to judge. */
  suspicious: number[];
}

const NEAR_DUPLICATE = 0.85;
const MIN_SHINGLES = 4;

/** Where content is first published; a copy of it elsewhere gives way to it. */
const ORIGINAL_HOSTS: ReadonlySet<string> = new Set([
  "stackoverflow.com",
  "stackexchange.com",
  "superuser.com",
  "serverfault.com",
  "askubuntu.com",
  "mathoverflow.net",
  "github.com",
  "gitlab.com",
  "developer.mozilla.org",
  "docs.python.org",
  "learn.microsoft.com",
  "wikipedia.org",
  "docs.rs",
  "pkg.go.dev",
]);

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Word 3-shingles of a snippet; CJK text counts each character as a word. */
function shingles(text: string): Set<string> {
  const words: string[] = [];
  for (const m of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    if (/[぀-ヿ㐀-鿿가-힯]/.test(m[0])) words.push(...m[0]);
    else words.push(m[0]);
  }
  const out = new Set<string>();
  for (let i = 0; i + 3 <= words.length; i++) out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return out;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size < MIN_SHINGLES || b.size < MIN_SHINGLES) return 0;
  let shared = 0;
  for (const s of a) if (b.has(s)) shared += 1;
  return shared / (a.size + b.size - shared);
}

interface Kept {
  hit: Hit;
  host: string;
  shingles: Set<string>;
}

// Title and snippet are scanned together so that signals split between them still combine. A title holds no newline
// (`makeHit` collapses it) and no finding or rewrite crosses a blank line, so the pair splits back where it was joined.
function joined(hit: Hit): string {
  return `${hit.title}\n\n${hit.snippet}`;
}

function rewritten(hit: Hit, rewrite: { text: string; neutralized: number }): Hit | null {
  if (rewrite.neutralized === 0) return null;
  const cut = rewrite.text.indexOf("\n\n");
  return {
    ...hit,
    title: truncate(rewrite.text.slice(0, cut), MAX_TITLE) || hit.title,
    snippet: truncate(rewrite.text.slice(cut + 2), MAX_SNIPPET),
  };
}

/**
 * Hits as `makeHit` builds them, screened for an agent to read, order kept: spam and scraper copies dropped,
 * instructions aimed at AI agents removed when certain. Hits that only look like injection are reported in `suspicious`.
 */
export function screenHits(hits: readonly Hit[], query: string): ScreenedHits {
  let filteredSpam = 0;
  const kept: Kept[] = [];
  for (const hit of hits) {
    const host = hostOf(hit.url);
    if (spamVerdict(hit, query).spam) {
      filteredSpam += 1;
      continue;
    }
    const own = shingles(hit.snippet);
    const twin = kept.find((k) => k.host !== host && jaccard(k.shingles, own) >= NEAR_DUPLICATE);
    filteredSpam += twin === undefined ? 0 : 1;
    if (twin === undefined) kept.push({ hit, host, shingles: own });
    else if (listedHost(host, ORIGINAL_HOSTS) !== null && listedHost(twin.host, ORIGINAL_HOSTS) === null) Object.assign(twin, { hit, host, shingles: own });
  }

  const neutralized: number[] = [];
  const suspicious: number[] = [];
  const out = kept.map(({ hit }, index): Hit => {
    const text = joined(hit);
    const scan = scanInjection(text);
    if (scan.level === "suspicious") suspicious.push(index);
    const changed = rewritten(hit, neutralize(text, scan));
    if (changed === null) return hit;
    neutralized.push(index);
    return changed;
  });
  return { hits: out, filteredSpam, neutralized, suspicious };
}

/**
 * A hit a decision model judged to instruct an AI agent, with every instruction finding in it rewritten; null when
 * the deterministic scan finds nothing in it to rewrite.
 */
export function neutralizeJudgedHit(hit: Hit): Hit | null {
  const text = joined(hit);
  return rewritten(hit, neutralizeWithin(text, scanInjection(text), [{ start: 0, end: text.length }]));
}
