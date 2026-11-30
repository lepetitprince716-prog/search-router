import { describe, expect, test } from "bun:test";
import { markdownTable, median, percentile, summarize, type QueryRecord } from "./report.ts";

function rec(over: Partial<QueryRecord>): QueryRecord {
  return { id: "q", kind: "docs", query: "x", hitCount: 5, elapsedMs: 1000, answeredBy: "you", calls: ["you"], hedges: 0, decisionCalls: [], gated: false, ...over };
}

describe("statistics", () => {
  test("median of odd, even and empty input", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBe(0);
  });

  test("nearest-rank percentile", () => {
    const v = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(percentile(v, 95)).toBe(19);
    expect(percentile(v, 100)).toBe(20);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 95)).toBe(0);
  });
});

describe("summarize", () => {
  test("share with three hits, latency, who answered and calls spent", () => {
    const s = summarize([
      rec({ hitCount: 8, elapsedMs: 900, answeredBy: "you", calls: ["you"] }),
      rec({ hitCount: 2, elapsedMs: 1500, answeredBy: "parallel", calls: ["you", "parallel"], hedges: 1 }),
      rec({ hitCount: 0, elapsedMs: 3000, answeredBy: null, calls: ["you", "parallel"] }),
      rec({ hitCount: 3, elapsedMs: 1100, answeredBy: "you", calls: ["you"] }),
    ]);
    expect(s.queries).toBe(4);
    expect(s.withThreeHits).toBe(2);
    expect(s.shareWithThreeHits).toBe(0.5);
    expect(s.medianMs).toBe(1300);
    expect(s.p95Ms).toBe(3000);
    expect(s.answeredBy).toEqual({ you: 2, parallel: 1, none: 1 });
    expect(s.calls).toEqual({ you: 4, parallel: 2 });
    expect(s.hedges).toBe(1);
    expect(s.callsPerQuery).toBe(1.5);
  });

  test("decision calls per provider, failed attempts included, and how often the gate ran", () => {
    const s = summarize([
      rec({ decisionCalls: ["gemini"], gated: true }),
      rec({ decisionCalls: ["gemini", "jev"], gated: true }),
      rec({ decisionCalls: [], gated: false }),
    ]);
    expect(s.decisionCalls).toEqual({ gemini: 2, jev: 1 });
    expect(s.gateRuns).toBe(2);
  });

  test("no records is all zeros", () => {
    expect(summarize([])).toEqual({
      queries: 0,
      withThreeHits: 0,
      shareWithThreeHits: 0,
      medianMs: 0,
      p95Ms: 0,
      answeredBy: {},
      calls: {},
      hedges: 0,
      callsPerQuery: 0,
      decisionCalls: {},
      gateRuns: 0,
    });
  });
});

describe("markdownTable", () => {
  test("one row per mode", () => {
    const table = markdownTable({ router: summarize([rec({}), rec({ hitCount: 1, answeredBy: null, calls: [] })]) });
    const lines = table.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe("| router | 1/2 (50%) | 1000 | 1000 | none 1, you 1 | you 1 | 0 | 0.5 | - | 0 |");
  });
});
