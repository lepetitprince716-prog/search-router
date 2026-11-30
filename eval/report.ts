// Pure part of the evaluation: per-query records in, per-mode statistics and the Markdown table out.

export interface QueryRecord {
  id: string;
  kind: string;
  query: string;
  hitCount: number;
  elapsedMs: number;
  /** Backend of the first hit, or null when nothing was found. */
  answeredBy: string | null;
  /** Backends asked in this query, one entry per call that really went out (an injected fault is not a call). */
  calls: string[];
  /** Calls started as a hedge beside one still running. */
  hedges: number;
  /** Decision provider of every decision call this query made, failed attempts included. */
  decisionCalls: string[];
  /** Whether the decision gate ran. */
  gated: boolean;
}

export interface ModeStats {
  queries: number;
  withThreeHits: number;
  shareWithThreeHits: number;
  medianMs: number;
  p95Ms: number;
  answeredBy: Record<string, number>;
  calls: Record<string, number>;
  /** Hedge starts over all queries. */
  hedges: number;
  /** Backend calls per query, averaged. */
  callsPerQuery: number;
  decisionCalls: Record<string, number>;
  /** Queries in which the decision gate ran. */
  gateRuns: number;
}

export const NO_ANSWER = "none";
export const MIN_HITS = 3;

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Nearest-rank percentile, `p` in (0, 100]. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

function tally(keys: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of keys) out[key] = (out[key] ?? 0) + 1;
  return out;
}

export function summarize(records: readonly QueryRecord[]): ModeStats {
  const latencies = records.map((r) => r.elapsedMs);
  const withThreeHits = records.filter((r) => r.hitCount >= MIN_HITS).length;
  return {
    queries: records.length,
    withThreeHits,
    shareWithThreeHits: records.length === 0 ? 0 : withThreeHits / records.length,
    medianMs: Math.round(median(latencies)),
    p95Ms: Math.round(percentile(latencies, 95)),
    answeredBy: tally(records.map((r) => r.answeredBy ?? NO_ANSWER)),
    calls: tally(records.flatMap((r) => r.calls)),
    hedges: records.reduce((sum, r) => sum + r.hedges, 0),
    callsPerQuery: records.length === 0 ? 0 : Math.round((records.reduce((sum, r) => sum + r.calls.length, 0) / records.length) * 100) / 100,
    decisionCalls: tally(records.flatMap((r) => r.decisionCalls)),
    gateRuns: records.filter((r) => r.gated).length,
  };
}

function counts(map: Readonly<Record<string, number>>): string {
  const entries = Object.entries(map).sort(([a], [b]) => a.localeCompare(b));
  return entries.length === 0 ? "-" : entries.map(([key, n]) => `${key} ${n}`).join(", ");
}

export function markdownTable(modes: Readonly<Record<string, ModeStats>>): string {
  const rows = Object.entries(modes).map(
    ([name, s]) =>
      `| ${name} | ${s.withThreeHits}/${s.queries} (${Math.round(s.shareWithThreeHits * 100)}%) | ${s.medianMs} | ${s.p95Ms} | ${counts(s.answeredBy)} | ${counts(s.calls)} | ${s.hedges} | ${s.callsPerQuery} | ${counts(s.decisionCalls)} | ${s.gateRuns} |`,
  );
  return [
    `| mode | queries with at least ${MIN_HITS} hits | median ms | p95 ms | answered by | calls | hedges | calls per query | decision calls | gate runs |`,
    "|---|---|---|---|---|---|---|---|---|---|",
    ...rows,
  ].join("\n");
}
