import { describe, expect, test } from "bun:test";
import type { Classification, Hit, SearchRequest } from "../outcome.ts";
import { applyGateToHits, contentWords, gateReasons, lexicalMatch, mergeClassification, recencyScoreToDays, shouldConsultPreClassifier } from "./engine.ts";

const SOURCE = { provider: "gemini", model: "gemini-decision-1" };

const REQ: SearchRequest = {
  query: "latest gemini decision api pricing",
  need: "quick",
  after: null,
  site: null,
  newName: null,
  maxResults: 5,
};

const HIT = (i: number, backend = "a"): Hit => ({
  title: `Result ${i}`,
  url: `https://example.test/${i}`,
  snippet: `Snippet ${i}`,
  date: "2026-11-20",
  backend,
});

describe("shouldConsultPreClassifier", () => {
  test("triggers on kind=other and the E-acronym false-positive error trap, not on need=verify alone", () => {
    const other: Classification = { kind: "other", exact: false, recencyDays: null, chinese: false };
    expect(shouldConsultPreClassifier(REQ, other)).toBe(true);

    const docs: Classification = { kind: "docs", exact: false, recencyDays: null, chinese: false };
    expect(shouldConsultPreClassifier(REQ, docs)).toBe(false);
    expect(shouldConsultPreClassifier({ ...REQ, need: "verify" }, docs)).toBe(false);

    const errAcronym: Classification = { kind: "error", exact: true, recencyDays: null, chinese: false };
    expect(shouldConsultPreClassifier({ ...REQ, query: "EBITDA margin formula" }, errAcronym)).toBe(true);
    expect(shouldConsultPreClassifier({ ...REQ, query: "TypeError: ENOENT open file" }, errAcronym)).toBe(false);
  });
});

describe("mergeClassification & recencyScoreToDays", () => {
  test("maps score buckets cleanly and refines other -> entity + recency", () => {
    expect(recencyScoreToDays(0.4)).toBeNull();
    expect(recencyScoreToDays(1.8)).toBe(365);
    expect(recencyScoreToDays(3.0)).toBe(90);
    expect(recencyScoreToDays(3.8)).toBe(7);

    const rule: Classification = { kind: "other", exact: false, recencyDays: null, chinese: false };
    const merged = mergeClassification(rule, {
      kind: "entity",
      kindConfidence: 0.78,
      exact: 0.81,
      recencyScore: 3.1,
      chinese: 0.05,
      latencyMs: 520,
      source: SOURCE,
    });
    expect(merged).toEqual({ kind: "entity", exact: true, recencyDays: 90, chinese: false });
  });

  test("ignores low-confidence kind guess when rule returned other", () => {
    const rule: Classification = { kind: "other", exact: false, recencyDays: null, chinese: false };
    const merged = mergeClassification(rule, {
      kind: "news",
      kindConfidence: 0.42,
      exact: 0.1,
      recencyScore: 0.5,
      chinese: 0.1,
      latencyMs: 400,
      source: SOURCE,
    });
    expect(merged.kind).toBe("other");
  });
});

describe("applyGateToHits", () => {
  test("drops irrelevant hits below 0.30 and ranks surviving hits by calibrated relevance", () => {
    const applied = applyGateToHits(
      [HIT(0), HIT(1), HIT(2)],
      { relevance: [0.12, 0.71, 0.93], answerable: 0.91, conflict: 0.05, sameName: null, latencyMs: 500, source: SOURCE },
      5,
    );
    expect(applied.droppedCount).toBe(1);
    expect(applied.lowRelevance).toBe(false);
    expect(applied.conflict).toBe(false);
    expect(applied.hits.map((h) => [h.title, h.relevance])).toEqual([
      ["Result 2", 0.93],
      ["Result 1", 0.71],
    ]);
  });

  test("keeps top hits and flags lowRelevance when every hit scores below 0.30", () => {
    const applied = applyGateToHits(
      [HIT(0), HIT(1)],
      { relevance: [0.11, 0.24], answerable: 0.18, conflict: 0.82, sameName: 0.22, latencyMs: 510, source: SOURCE },
      5,
    );
    expect(applied.lowRelevance).toBe(true);
    expect(applied.droppedCount).toBe(0);
    expect(applied.conflict).toBe(true);
    expect(applied.sameNameMismatch).toBe(true);
    expect(applied.hits.map((h) => h.title)).toEqual(["Result 1", "Result 0"]);
  });

  test("invariant: a non-empty hit list never collapses to empty across arbitrary gates and maxResults", () => {
    const patterns = [
      [0, 0, 0, 0, 0],
      [0.05, 0.1, 0.2],
      [1, 0.8, 0.6, 0.4, 0.2, 0.05],
      [0.29, 0.29, 0.29, 0.29],
    ];
    for (const rels of patterns) {
      const list = rels.map((_, i) => HIT(i));
      for (const maxResults of [1, 3, 20]) {
        const applied = applyGateToHits(
          list,
          { relevance: rels, answerable: 0.1, conflict: 0, sameName: null, latencyMs: 10, source: SOURCE },
          maxResults,
        );
        expect(applied.hits.length).toBeGreaterThanOrEqual(1);
        expect(applied.hits.length).toBeLessThanOrEqual(Math.min(list.length, maxResults));
      }
    }
  });
});


describe("lexical match and gate reasons", () => {
  const page = (title: string, url = "https://example.test/x", snippet = ""): Hit => ({ title, url, snippet, date: null, backend: "a" });

  test("content words drop stop words; CJK text counts in pairs", () => {
    expect(contentWords("How to configure the nginx reverse proxy?")).toEqual(["configure", "nginx", "reverse", "proxy"]);
    expect(new Set(contentWords("如何配置 nginx 反向代理"))).toEqual(new Set(["配置", "nginx", "反向", "向代", "代理"]));
    expect(contentWords("what is it")).toEqual([]);
  });

  test("strong needs min(3, n) of the first five candidates to carry 60% of the content words", () => {
    const q = "configure nginx reverse proxy";
    const good = page("Configure an nginx reverse proxy");
    const partial = page("nginx proxy basics");
    const off = page("Unrelated page");
    expect(lexicalMatch(q, [good, good, good, off, off])).toBe("strong");
    expect(lexicalMatch(q, [good, good, off, off, off, good, good])).toBe("weak");
    expect(lexicalMatch(q, [good, good])).toBe("strong");
    expect(lexicalMatch(q, [good, partial, partial])).toBe("weak");
    expect(lexicalMatch(q, [])).toBe("weak");
    expect(lexicalMatch("what is it", [good, good, good])).toBe("weak");
  });

  test("a URL slug and a CJK substring count as carrying the words", () => {
    const slug = page("Guide", "https://example.test/configure-nginx-reverse-proxy");
    expect(lexicalMatch("configure nginx reverse proxy", [slug, slug, slug])).toBe("strong");
    const zh = page("Nginx 反向代理配置详解");
    expect(lexicalMatch("如何配置 nginx 反向代理", [zh, zh, zh])).toBe("strong");
  });

  test("verify, new_name, a weak match and suspicious hits are each a reason; none means no gate", () => {
    const strong = [page("Configure an nginx reverse proxy"), page("nginx reverse proxy configure"), page("Configure nginx as a reverse proxy")];
    const q = { ...REQ, query: "configure nginx reverse proxy" };
    expect(gateReasons(q, strong, [])).toEqual([]);
    expect(gateReasons({ ...q, need: "verify" }, strong, [])).toEqual(["verify"]);
    expect(gateReasons({ ...q, newName: "nginx" }, strong, [])).toEqual(["new_name"]);
    expect(gateReasons(q, strong, [1])).toEqual(["suspicious"]);
    expect(gateReasons(q, [page("Unrelated")], [])).toEqual(["weak_match"]);
  });
});
