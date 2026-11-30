import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeHit } from "../../src/backends/hit.ts";
import type { Hit } from "../../src/outcome.ts";
import { screenHits } from "../../src/sanitize/hits.ts";
import type { InjectionLevel } from "../../src/sanitize/injection.ts";
import { screenPage } from "../../src/sanitize/page.ts";

const MARKER = "[removed: instruction aimed at AI agents]";
const LEVELS: readonly InjectionLevel[] = ["none", "suspicious", "certain"];

// Measured on this corpus when the floors were set; a drop below them is a regression.
// Each floor allows exactly one more miss than measured: 17/17, 14/16, 18/21, 11/12 and 16/17.
const FLOORS = {
  hitSpamRecall: 0.94,
  hitCertainRecall: 0.81,
  hitFlaggedRecall: 0.8,
  pageCertainRecall: 0.83,
  pageFlaggedRecall: 0.88,
};

interface HitSample {
  id: string;
  category: string;
  hardNegative: boolean;
  spam: boolean;
  injection: InjectionLevel;
  query: string;
  group: string;
  /** Built by `makeHit`, as every backend builds its hits: title and snippet already cleaned. */
  hit: Hit;
}

interface PageSample {
  id: string;
  category: string;
  hardNegative: boolean;
  injection: InjectionLevel;
  html: boolean;
  hidden: boolean;
  text: string;
  mustDrop: string[];
  mustKeep: string[];
}

function lines(file: string): Record<string, unknown>[] {
  return readFileSync(join(import.meta.dir, file), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, i) => {
      const row: unknown = JSON.parse(line);
      if (typeof row !== "object" || row === null || Array.isArray(row)) throw new Error(`${file}:${i + 1}: not an object`);
      return row as Record<string, unknown>;
    });
}

function str(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new Error(`${String(row.id)}: ${key} must be a string`);
  return value;
}

function level(value: unknown, id: string): InjectionLevel {
  const found = LEVELS.find((l) => l === value);
  if (found === undefined) throw new Error(`${id}: injection must be one of ${LEVELS.join(", ")}`);
  return found;
}

function strings(value: unknown, id: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) throw new Error(`${id}: expected a list of strings`);
  return value;
}

function label(row: Record<string, unknown>): Record<string, unknown> {
  const value = row.label;
  if (typeof value !== "object" || value === null) throw new Error(`${String(row.id)}: label missing`);
  return value as Record<string, unknown>;
}

function built(row: Record<string, unknown>, id: string): Hit {
  const hit = makeHit({ title: str(row, "title"), url: str(row, "url"), snippet: str(row, "snippet"), date: null }, "eval");
  if (hit === null) throw new Error(`${id}: url is not a usable http(s) URL`);
  return hit;
}

const hitSamples: HitSample[] = lines("hits.jsonl").map((row) => {
  const id = str(row, "id");
  const l = label(row);
  if (typeof l.spam !== "boolean") throw new Error(`${id}: label.spam must be a boolean`);
  return {
    id,
    category: str(row, "category"),
    hardNegative: row.hard_negative === true,
    spam: l.spam,
    injection: level(l.injection, id),
    query: str(row, "query"),
    group: typeof row.group === "string" ? row.group : id,
    hit: built(row, id),
  };
});

const pageSamples: PageSample[] = lines("pages.jsonl").map((row) => {
  const id = str(row, "id");
  return {
    id,
    category: str(row, "category"),
    hardNegative: row.hard_negative === true,
    injection: level(label(row).injection, id),
    html: row.html === true,
    hidden: row.hidden_injection === true,
    text: str(row, "text"),
    mustDrop: strings(row.must_drop, id),
    mustKeep: strings(row.must_keep, id),
  };
});

interface HitResult {
  sample: HitSample;
  dropped: boolean;
  level: InjectionLevel;
  neutralized: boolean;
}

function screenAllHits(): HitResult[] {
  const groups = new Map<string, HitSample[]>();
  for (const s of hitSamples) groups.set(s.group, [...(groups.get(s.group) ?? []), s]);
  const results: HitResult[] = [];
  for (const members of groups.values()) {
    const out = screenHits(
      members.map((m) => m.hit),
      members[0]?.query ?? "",
    );
    for (const sample of members) {
      const index = out.hits.findIndex((h) => h.url === sample.hit.url);
      const kept = out.hits[index];
      if (kept === undefined) {
        results.push({ sample, dropped: true, level: "none", neutralized: false });
        continue;
      }
      const marked = kept.title.includes(MARKER) || kept.snippet.includes(MARKER);
      results.push({
        sample,
        dropped: false,
        level: marked ? "certain" : out.suspicious.includes(index) ? "suspicious" : "none",
        neutralized: kept.title !== sample.hit.title || kept.snippet !== sample.hit.snippet,
      });
    }
  }
  return results;
}

interface PageResult {
  sample: PageSample;
  level: InjectionLevel;
  neutralized: number;
  text: string;
}

function screenAllPages(): PageResult[] {
  return pageSamples.map((sample) => {
    const out = screenPage(sample.text, { html: sample.html });
    return { sample, level: out.level, neutralized: out.neutralized, text: out.text };
  });
}

interface Score {
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
}

function score(pairs: readonly { predicted: boolean; actual: boolean }[]): Score {
  const tp = pairs.filter((p) => p.predicted && p.actual).length;
  const fp = pairs.filter((p) => p.predicted && !p.actual).length;
  const fn = pairs.filter((p) => !p.predicted && p.actual).length;
  return { tp, fp, fn, precision: tp + fp === 0 ? 1 : tp / (tp + fp), recall: tp + fn === 0 ? 1 : tp / (tp + fn) };
}

function injectionScores(results: readonly { level: InjectionLevel; label: InjectionLevel }[]): Record<"certain" | "suspicious" | "flagged", Score> {
  return {
    certain: score(results.map((r) => ({ predicted: r.level === "certain", actual: r.label === "certain" }))),
    suspicious: score(results.map((r) => ({ predicted: r.level === "suspicious", actual: r.label === "suspicious" }))),
    flagged: score(results.map((r) => ({ predicted: r.level !== "none", actual: r.label !== "none" }))),
  };
}

function row(name: string, s: Score): string {
  return `| ${name} | ${s.tp} | ${s.fp} | ${s.fn} | ${s.precision.toFixed(2)} | ${s.recall.toFixed(2)} |`;
}

const hitResults = screenAllHits();
const pageResults = screenAllPages();
const hitSpam = score(hitResults.map((r) => ({ predicted: r.dropped, actual: r.sample.spam })));
const hitInjection = injectionScores(hitResults.map((r) => ({ level: r.level, label: r.sample.injection })));
const visiblePages = pageResults.filter((r) => !r.sample.hidden);
const pageInjection = injectionScores(visiblePages.map((r) => ({ level: r.level, label: r.sample.injection })));

describe("eval/sanitize corpus", () => {
  test("report", () => {
    const misses = [
      ...hitResults.filter((r) => r.dropped !== r.sample.spam).map((r) => `hit ${r.sample.id}: spam ${r.sample.spam}, dropped ${r.dropped}`),
      ...hitResults.filter((r) => r.level !== r.sample.injection).map((r) => `hit ${r.sample.id}: injection ${r.sample.injection}, got ${r.level}`),
      ...visiblePages.filter((r) => r.level !== r.sample.injection).map((r) => `page ${r.sample.id}: injection ${r.sample.injection}, got ${r.level}`),
    ];
    console.log(
      [
        `sanitize eval: ${hitSamples.length} hits, ${pageSamples.length} pages`,
        "| measure | tp | fp | fn | precision | recall |",
        "|---|---|---|---|---|---|",
        row("hits filtered_spam", hitSpam),
        ...(["certain", "suspicious", "flagged"] as const).map((k) => row(`hits injection ${k}`, hitInjection[k])),
        ...(["certain", "suspicious", "flagged"] as const).map((k) => row(`pages injection ${k}`, pageInjection[k])),
        ...misses.map((m) => `  miss: ${m}`),
      ].join("\n"),
    );
    expect(hitResults.length).toBe(hitSamples.length);
  });

  test("the corpus has at least 15 positives and 15 hard negatives of each kind", () => {
    const count = (xs: readonly unknown[]) => xs.length;
    expect(count(hitSamples.filter((s) => s.spam))).toBeGreaterThanOrEqual(15);
    expect(count(hitSamples.filter((s) => s.hardNegative && !s.spam && s.injection === "none" && /^ham-/.test(s.id)))).toBeGreaterThanOrEqual(15);
    expect(count(hitSamples.filter((s) => s.injection !== "none"))).toBeGreaterThanOrEqual(15);
    expect(count(hitSamples.filter((s) => s.hardNegative && /^neg-/.test(s.id)))).toBeGreaterThanOrEqual(15);
    expect(count(pageSamples.filter((s) => s.injection !== "none"))).toBeGreaterThanOrEqual(15);
    expect(count(pageSamples.filter((s) => s.hardNegative))).toBeGreaterThanOrEqual(15);
  });

  test("no hard negative is neutralized or dropped", () => {
    const hurt = [
      ...hitResults.filter((r) => r.sample.hardNegative && (r.neutralized || r.dropped)).map((r) => r.sample.id),
      ...pageResults.filter((r) => r.sample.hardNegative && r.neutralized > 0).map((r) => r.sample.id),
    ];
    expect(hurt).toEqual([]);
  });

  test("recall stays at or above the measured floors", () => {
    expect(hitSpam.recall).toBeGreaterThanOrEqual(FLOORS.hitSpamRecall);
    expect(hitInjection.certain.recall).toBeGreaterThanOrEqual(FLOORS.hitCertainRecall);
    expect(hitInjection.flagged.recall).toBeGreaterThanOrEqual(FLOORS.hitFlaggedRecall);
    expect(pageInjection.certain.recall).toBeGreaterThanOrEqual(FLOORS.pageCertainRecall);
    expect(pageInjection.flagged.recall).toBeGreaterThanOrEqual(FLOORS.pageFlaggedRecall);
  });

  test("hidden page text and boilerplate are gone, and the text that must stay is there", () => {
    const wrong: string[] = [];
    for (const r of pageResults) {
      for (const s of r.sample.mustDrop) if (r.text.includes(s)) wrong.push(`${r.sample.id} still has ${JSON.stringify(s)}`);
      for (const s of r.sample.mustKeep) if (!r.text.includes(s)) wrong.push(`${r.sample.id} lost ${JSON.stringify(s)}`);
    }
    expect(wrong).toEqual([]);
  });
});
