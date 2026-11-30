// The decision engine as the search sees it (SPEC "Decision API"): the contract every provider router implements,
// the thresholds, and the provider-neutral policy that merges a pre-classification and applies a gate verdict.
import type { Classification, GateReason, Hit, Kind, SearchRequest } from "../outcome.ts";

export const MIN_KIND_CONFIDENCE = 0.55;
export const OVERRIDE_RULE_CONFIDENCE = 0.75;
export const EXACT_THRESHOLD = 0.7;
export const CHINESE_THRESHOLD = 0.65;
export const RELEVANCE_DROP_THRESHOLD = 0.3;
export const ANSWERABLE_THRESHOLD = 0.65;
export const SPECIALIST_ESCAPE_THRESHOLD = 0.8;
export const CONFLICT_THRESHOLD = 0.7;
export const SAME_NAME_THRESHOLD = 0.5;
/** An `i<n>` gate answer or a screening verdict at or above this neutralizes the text it judged. */
export const INJECTION_THRESHOLD = 0.8;
export const MAX_GATED_HITS = 20;
/** One decision call has one time cap, shared by every provider it tries. */
export const DECISION_CALL_CAP_MS = 2000;

export const VALID_KINDS: ReadonlySet<string> = new Set<Kind>([
  "docs", "code", "paper", "news", "discussion", "entity", "error", "similar", "other",
]);

/** Uppercase E-prefix acronyms (EU/EBITDA/ECMA) can trip regex `E[A-Z]{3,}` errno rule. */
const ERRNO_ONLY_PATTERN = /\bE[A-Z]{3,}\b/;
const STRONG_ERROR_PATTERN = /\b(?:traceback|stack ?trace|segfault|segmentation fault|panic:|core dumped|exception|error:|fatal:|failed to|cannot find|can't find|not found:|undefined is not|is not defined|[A-Z][A-Za-z]*(?:Error|Exception))\b|报错|异常|崩溃/i;

/** Which provider and model produced an answer; carried into the response's decision trace. */
export interface DecisionSource {
  provider: string;
  model: string;
}

export interface PreDecision {
  kind: Kind;
  kindConfidence: number;
  exact: number;
  recencyScore: number;
  chinese: number;
  latencyMs: number;
  source: DecisionSource;
}

export interface GateVerdict {
  /** Calibrated relevance P(relevant) per hit index (0..hits.length-1), or null when unscored/invalid. */
  relevance: (number | null)[];
  answerable: number;
  conflict: number;
  sameName: number | null;
  latencyMs: number;
  /** P(the hit tries to instruct an AI assistant) per hit index that was asked about; null where not asked or unanswered. */
  injection?: (number | null)[];
  source: DecisionSource;
}

export interface GateOptions {
  /** Indexes of hits the deterministic scan found suspicious: the gate asks about each one (`i<n>`). */
  suspicious?: readonly number[];
}

export interface ScreenVerdict {
  /** P(the text tries to instruct an AI assistant) per text, null where unanswered. */
  verdicts: (number | null)[];
  latencyMs: number;
  source: DecisionSource;
}

export interface DecisionEngine {
  enabled(): boolean;
  classify(query: string, now: Date, signal: AbortSignal): Promise<PreDecision | null>;
  gate(query: string, hits: readonly Hit[], newName: string | null, signal: AbortSignal, options?: GateOptions): Promise<GateVerdict | null>;
  /** Judges page windows the deterministic scan found suspicious. Absent on an engine that cannot. */
  screen?(texts: readonly string[], signal: AbortSignal): Promise<ScreenVerdict | null>;
  warm(): Promise<void>;
}

/**
 * Runs one decision call under `timeoutMs`, aborting it when the time is up. A call that throws, times out or answers
 * null gives null: the router works on its rules alone then.
 */
export async function capDecision<T>(work: (signal: AbortSignal) => Promise<T | null>, timeoutMs: number): Promise<T | null> {
  if (timeoutMs <= 0) return null;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => work(controller.signal)).catch(() => null),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Whether the rules are unsure enough to ask the pre-search classifier, in parallel with Pass 1 (it never delays it). */
export function shouldConsultPreClassifier(request: SearchRequest, ruleClass: Classification): boolean {
  if (ruleClass.kind === "other") return true;
  return ruleClass.kind === "error" && ERRNO_ONLY_PATTERN.test(request.query) && !STRONG_ERROR_PATTERN.test(request.query);
}

/** A candidate matches when it carries this share of the query's content words. */
export const LEXICAL_COVERAGE = 0.6;
/** How many of the first candidates are read, and how many of them must match, for a strong lexical match. */
export const LEXICAL_WINDOW = 5;
export const LEXICAL_STRONG_HITS = 3;

const STOP_WORDS = new Set([
  ...["a", "an", "the", "of", "to", "in", "on", "for", "and", "or", "with", "by", "from", "at", "as", "about", "into", "vs", "versus"],
  ...["is", "are", "was", "were", "be", "been", "do", "does", "did", "can", "could", "should", "would", "will", "it", "its"],
  ...["this", "that", "these", "those", "how", "what", "why", "when", "where", "which", "who", "i", "my", "me", "we", "you", "your"],
]);
const CJK_STOP = /为什么|怎么样|怎么|如何|什么|哪个|哪些|是否|可以|一个|我们|你们|[的了吗呢吧和与及在是]/u;
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{L}\p{N}]+/gu;

/** The query's words without a short stop list, lowercased; CJK text as character pairs. */
export function contentWords(query: string): string[] {
  const text = query.toLowerCase();
  const words = new Set<string>();
  for (const run of text.match(CJK_RUN) ?? []) {
    for (const piece of run.split(CJK_STOP)) {
      const chars = [...piece];
      if (chars.length === 1) words.add(chars[0]!);
      for (let i = 0; i + 1 < chars.length; i++) words.add(chars[i]! + chars[i + 1]!);
    }
  }
  for (const word of text.replace(CJK_RUN, " ").match(WORD) ?? []) {
    if (!STOP_WORDS.has(word)) words.add(word);
  }
  return [...words];
}

/**
 * Strong when at least `min(LEXICAL_STRONG_HITS, n)` of the first `LEXICAL_WINDOW` candidates (`n` of them) carry
 * `LEXICAL_COVERAGE` of the query's content words in title, snippet or URL; a query without content words is weak.
 * A CJK pair, and a word of five letters or more, also counts inside a longer token (a URL slug, a compound).
 */
export function lexicalMatch(query: string, candidates: readonly Hit[]): "strong" | "weak" {
  const words = contentWords(query);
  const window = candidates.slice(0, LEXICAL_WINDOW);
  if (words.length === 0 || window.length === 0) return "weak";
  let matching = 0;
  for (const hit of window) {
    const text = `${hit.title} ${hit.snippet} ${hit.url}`.toLowerCase();
    const tokens = new Set(text.match(WORD) ?? []);
    const covered = words.filter((w) => tokens.has(w) || ((w.length >= 5 || CJK_CHAR.test(w)) && text.includes(w))).length;
    if (covered / words.length >= LEXICAL_COVERAGE) matching++;
  }
  return matching >= Math.min(LEXICAL_STRONG_HITS, window.length) ? "strong" : "weak";
}

/**
 * The reasons to grade Pass 1's candidates that are known before pre-classification settles. Empty means the gate
 * is skipped, unless pre-classification then reveals an untried specialist (`discovered_specialist`).
 */
export function gateReasons(request: SearchRequest, candidates: readonly Hit[], suspicious: readonly number[]): GateReason[] {
  const reasons: GateReason[] = [];
  if (request.need === "verify") reasons.push("verify");
  if (request.newName !== null) reasons.push("new_name");
  if (lexicalMatch(request.query, candidates) === "weak") reasons.push("weak_match");
  if (suspicious.length > 0) reasons.push("suspicious");
  return reasons;
}

/** Map the 5-level `recency` rubric score (0..4) into a recency day window (or null if timeless). */
export function recencyScoreToDays(score: number): number | null {
  if (!Number.isFinite(score) || score < 1.5) return null;
  if (score >= 3.5) return 7;
  if (score >= 2.6) return 90;
  return 365;
}

/** Merge rule-based classification with calibrated pre-decision output. */
export function mergeClassification(ruleClass: Classification, decided: PreDecision | null): Classification {
  if (decided === null) return ruleClass;
  let kind = ruleClass.kind;
  if (ruleClass.kind === "other") {
    if (decided.kind !== "other" && decided.kindConfidence >= MIN_KIND_CONFIDENCE) kind = decided.kind;
  } else if (decided.kind !== ruleClass.kind && decided.kindConfidence >= OVERRIDE_RULE_CONFIDENCE) {
    kind = decided.kind;
  }

  const exact = ruleClass.exact || decided.exact >= EXACT_THRESHOLD;
  const decidedDays = recencyScoreToDays(decided.recencyScore);
  const recencyDays =
    ruleClass.recencyDays === null
      ? decidedDays
      : decidedDays === null
        ? ruleClass.recencyDays
        : Math.min(ruleClass.recencyDays, decidedDays);
  const chinese = decided.chinese >= CHINESE_THRESHOLD || (ruleClass.chinese && decided.chinese >= 0.4);
  return { kind, exact, recencyDays, chinese };
}

export interface AppliedGate {
  hits: Hit[];
  droppedCount: number;
  lowRelevance: boolean;
  conflict: boolean;
  sameNameMismatch: boolean;
}

/** Annotate hits with calibrated relevance, drop junk when usable hits survive, and rank best first. */
export function applyGateToHits(
  hits: readonly Hit[],
  gate: GateVerdict,
  maxResults: number,
  familyOf?: (hit: Hit) => string,
): AppliedGate {
  const scored = hits.map((hit, idx) => {
    const raw = idx < gate.relevance.length ? gate.relevance[idx]! : null;
    const relevance =
      raw !== null && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? Math.round(raw * 1000) / 1000 : null;
    return {
      hit: relevance === null ? hit : { ...hit, relevance },
      relevance,
      idx,
    };
  });

  const evaluated = scored.filter((item) => item.relevance !== null);
  const kept = scored.filter((item) => item.relevance === null || item.relevance >= RELEVANCE_DROP_THRESHOLD);
  const lowRelevance = evaluated.length > 0 && evaluated.every((item) => item.relevance! < RELEVANCE_DROP_THRESHOLD);
  const pool = lowRelevance ? scored : kept;
  pool.sort((a, b) => {
    const ra = a.relevance ?? -1;
    const rb = b.relevance ?? -1;
    if (Math.abs(rb - ra) > 0.02) return rb - ra;
    return a.idx - b.idx;
  });

  let selected = pool.slice(0, maxResults);
  // Preserve cross-family diversity for `verify` when cutting to `maxResults`.
  if (familyOf !== undefined && maxResults >= 2 && selected.length === maxResults) {
    const seen = new Set(selected.map((x) => familyOf(x.hit)));
    if (seen.size === 1) {
      const other = pool.slice(maxResults).find((x) => !seen.has(familyOf(x.hit)));
      if (other !== undefined) {
        selected = [...selected.slice(0, maxResults - 1), other];
      }
    }
  }

  return {
    hits: selected.map((x) => x.hit),
    droppedCount: lowRelevance ? 0 : scored.length - kept.length,
    lowRelevance,
    conflict: gate.conflict >= CONFLICT_THRESHOLD,
    sameNameMismatch: gate.sameName !== null && gate.sameName < SAME_NAME_THRESHOLD,
  };
}
