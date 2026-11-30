import { INJECTION_THRESHOLD, type GateVerdict } from "../decision/engine.ts";
import type { Hit } from "../outcome.ts";
import { neutralizeJudgedHit, screenHits } from "../sanitize/hits.ts";
import { canonicalUrl } from "./merge.ts";

export interface ScreenFlags {
  filteredSpam: boolean;
  injectionSanitized: boolean;
}

/**
 * What the deterministic layers and the gate's `i<n>` answers did to the hits of one search (SPEC "Untrusted text").
 * Every pass screens its arrivals here before they are merged, so no hit reaches the gate or the caller without it.
 * Hits are tracked by canonical URL: merging keeps one hit per URL.
 */
export interface HitScreen {
  /** One pass's arrivals, in arrival order: spam dropped, certain injections neutralized. */
  screen(arrivals: readonly Hit[]): Hit[];
  /** Indexes of the candidates the scan found suspicious and no gate has judged yet. */
  suspiciousIn(candidates: readonly Hit[]): number[];
  /** The candidates a gate was asked about, with each hit judged an injection neutralized. */
  applyGate(candidates: readonly Hit[], verdict: GateVerdict): Hit[];
  flags(returned: readonly Hit[]): ScreenFlags;
}

export function hitScreen(query: string): HitScreen {
  let filteredSpam = 0;
  const suspicious = new Set<string>();
  const neutralized = new Set<string>();
  return {
    screen(arrivals) {
      const out = screenHits(arrivals, query);
      filteredSpam += out.filteredSpam;
      for (const i of out.suspicious) suspicious.add(canonicalUrl(out.hits[i]!.url));
      for (const i of out.neutralized) neutralized.add(canonicalUrl(out.hits[i]!.url));
      return out.hits;
    },
    suspiciousIn(candidates) {
      return candidates.flatMap((hit, i) => (suspicious.has(canonicalUrl(hit.url)) ? [i] : []));
    },
    applyGate(candidates, verdict) {
      const answers = verdict.injection;
      if (answers === undefined) return [...candidates];
      return candidates.map((hit, i) => {
        const p = answers[i] ?? null;
        if (p === null) return hit;
        const key = canonicalUrl(hit.url);
        suspicious.delete(key);
        if (p < INJECTION_THRESHOLD) return hit;
        const judged = neutralizeJudgedHit(hit);
        if (judged === null) return hit;
        neutralized.add(key);
        return judged;
      });
    },
    flags(returned) {
      return {
        filteredSpam: filteredSpam > 0,
        injectionSanitized: returned.some((hit) => neutralized.has(canonicalUrl(hit.url))),
      };
    },
  };
}
