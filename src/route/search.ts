import {
  ANSWERABLE_THRESHOLD,
  applyGateToHits,
  capDecision,
  DECISION_CALL_CAP_MS,
  gateReasons,
  MAX_GATED_HITS,
  mergeClassification,
  RELEVANCE_DROP_THRESHOLD,
  shouldConsultPreClassifier,
  SPECIALIST_ESCAPE_THRESHOLD,
  type DecisionEngine,
  type GateVerdict,
  type PreDecision,
} from "../decision/engine.ts";
import type { Ledger } from "../ledger/store.ts";
import type { Backend, DecisionTrace, GateReason, Hit, SearchRequest, SearchResponse } from "../outcome.ts";
import { classify } from "../query/classify.ts";
import { snapshotOrEmpty } from "./cooldown.ts";
import { execute, type Attempt, type ExecConfig } from "./execute.ts";
import type { Faults } from "./faults.ts";
import { canonicalUrl, interleave, mergeHits } from "./merge.ts";
import { plan, specialistOrNot, type SkippedBackend } from "./plan.ts";
import { hitScreen } from "./screen.ts";
import { warningsFor, type DecisionWarningFlags } from "./warnings.ts";

export interface SearchDeps {
  backends: readonly Backend[];
  ledger: Ledger;
  faults: Faults;
  config: ExecConfig;
  /** False leaves `paid` backends out of the plan (`SEARCH_ROUTER_PAID=off`). Default true. */
  allowPaid?: boolean;
  /** Optional calibrated decision model for zero-delay parallel pre-classification and post-search gating. */
  decision?: DecisionEngine;
  now?: () => number;
}

const PRE_CLASSIFY_GRACE_MS = 60;
const PRE_CLASSIFY_EMPTY_WAIT_MS = 300;
const MIN_PASS2_BUDGET_MS = 300;

function mergeSkipped(primary: readonly SkippedBackend[], secondary: readonly SkippedBackend[]): SkippedBackend[] {
  const seen = new Set(primary.map((s) => s.backend));
  const merged = [...primary];
  for (const s of secondary) {
    if (!seen.has(s.backend)) {
      seen.add(s.backend);
      merged.push(s);
    }
  }
  return merged;
}

/** Classify, plan, execute with hedging, gate/failover when decision engine is enabled, merge, and report coverage. */
export async function search(request: SearchRequest, deps: SearchDeps): Promise<SearchResponse> {
  const clock = deps.now ?? Date.now;
  const started = clock();
  const allowPaid = deps.allowPaid ?? true;
  const ruleClass = classify(request.query, new Date(started));
  const decision = deps.decision?.enabled() ? deps.decision : undefined;

  // One look at the ledger per search: Pass 1, Pass 2, and the executor all share this snapshot.
  const snapshot = snapshotOrEmpty(deps.ledger, deps.backends, started);
  const chosen = plan(ruleClass, request, deps.backends, snapshot, started, allowPaid);

  // SPEC "Classification": pre-classification runs in parallel and never delays the first backend call.
  let preController: AbortController | null = null;
  let prePromise: Promise<PreDecision | null> | null = null;
  if (decision !== undefined && shouldConsultPreClassifier(request, ruleClass)) {
    preController = new AbortController();
    prePromise = decision.classify(request.query, new Date(started), preController.signal).catch(() => null);
  }

  const run1 = await execute({
    backends: chosen.order,
    request,
    kind: ruleClass.kind,
    config: deps.config,
    ledger: deps.ledger,
    snapshot,
    faults: deps.faults,
    now: clock,
  });

  const remainingMs = () => Math.max(0, deps.config.deadlineMs - (clock() - started));

  const settlePre = async (capMs: number): Promise<PreDecision | null> => {
    if (prePromise === null || preController === null) return null;
    const waitMs = Math.min(capMs, remainingMs());
    let preTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        prePromise,
        new Promise<null>((resolve) => {
          preTimer = setTimeout(() => {
            preController?.abort();
            resolve(null);
          }, waitMs);
        }),
      ]);
    } finally {
      clearTimeout(preTimer);
      preController.abort();
    }
  };

  const family = new Map(deps.backends.map((b) => [b.id, b.family]));
  const familyOf = (h: Hit) => family.get(h.backend) ?? h.backend;
  const combineArrivals = (arrivals: readonly Hit[]) =>
    request.need === "verify" ? interleave(arrivals, familyOf) : [...arrivals];

  let allAttempts: Attempt[] = [...run1.attempts];
  let winner = run1.winner;
  let allSkipped: SkippedBackend[] = [...chosen.skipped];
  let planOrderIds = chosen.order.map((b) => b.id);

  // Keep up to MAX_GATED_HITS candidates for the post-search gate so dropping junk still fills `maxResults`.
  const candidateCap = decision !== undefined ? Math.max(request.maxResults, MAX_GATED_HITS) : request.maxResults;
  const screen = hitScreen(request.query);
  let candidates = mergeHits(combineArrivals(screen.screen(run1.arrivals)), request.after, candidateCap);

  let preDecision: PreDecision | null = null;
  let gateVerdict: GateVerdict | null = null;
  let decisionLatencyMs = 0;
  let secondPass = false;
  const reasons: GateReason[] =
    decision !== undefined && candidates.length > 0 ? gateReasons(request, candidates, screen.suspiciousIn(candidates)) : [];

  // Every gate call asks about the candidates still suspicious, and its `i<n>` answers neutralize at once, so the
  // hits Pass 2 merges with, and those the caller gets, already carry them.
  const runGate = async (): Promise<GateVerdict | null> => {
    if (decision === undefined) return null;
    const asked = candidates;
    const suspicious = screen.suspiciousIn(asked);
    const verdict = await capDecision(
      (sig) => decision.gate(request.query, asked, request.newName, sig, { suspicious }),
      Math.min(DECISION_CALL_CAP_MS, remainingMs()),
    );
    if (verdict === null) return null;
    decisionLatencyMs += verdict.latencyMs;
    candidates = screen.applyGate(asked, verdict);
    return verdict;
  };

  // SPEC "When it is called": the gate grades Pass 1 only when there is a reason to, overlapping what is left of
  // pre-classification; without one, pre-classification gets a short grace after Pass 1 and the hits go out as they are.
  if (reasons.length > 0) {
    gateVerdict = await runGate();
    preDecision = await settlePre(PRE_CLASSIFY_GRACE_MS);
  } else {
    preDecision = await settlePre(candidates.length > 0 ? PRE_CLASSIFY_GRACE_MS : PRE_CLASSIFY_EMPTY_WAIT_MS);
  }
  if (preDecision !== null) decisionLatencyMs += preDecision.latencyMs;

  const classification = mergeClassification(ruleClass, preDecision);

  if (decision !== undefined) {
    const triedIds = new Set(allAttempts.map((a) => a.backend.id));
    const triedSpecialists = allAttempts.some((a) => specialistOrNot(a.backend, classification, request));
    const discoveredSpecialist =
      classification.kind !== ruleClass.kind &&
      !triedSpecialists &&
      deps.backends.some((b) => !triedIds.has(b.id) && specialistOrNot(b, classification, request));

    if (reasons.length === 0 && candidates.length > 0 && discoveredSpecialist) {
      reasons.push("discovered_specialist");
      gateVerdict = await runGate();
    }

    const pass1Applied =
      gateVerdict !== null
        ? applyGateToHits(candidates, gateVerdict, request.maxResults, request.need === "verify" ? familyOf : undefined)
        : null;
    const gateFailed =
      gateVerdict !== null &&
      (gateVerdict.answerable < ANSWERABLE_THRESHOLD ||
        pass1Applied?.lowRelevance === true ||
        (discoveredSpecialist && gateVerdict.answerable < SPECIALIST_ESCAPE_THRESHOLD));
    const emptyWithSpecialist = candidates.length === 0 && discoveredSpecialist;

    if ((gateFailed || emptyWithSpecialist) && remainingMs() >= MIN_PASS2_BUDGET_MS) {
      const untriedBackends = deps.backends.filter((b) => !triedIds.has(b.id));
      // SPEC: paid backends run only when earlier calls ended without results.
      const allowPaidForPass2 = candidates.length === 0 ? allowPaid : false;
      const plan2 = plan(classification, request, untriedBackends, snapshot, started, allowPaidForPass2);
      const triedFamilies = new Set(
        allAttempts.filter((a) => a.outcome.type === "hits").map((a) => family.get(a.backend.id) ?? a.backend.id),
      );
      // Keep paid last; among free backends prefer untried specialists, then a fresh index family.
      const order2 = [...plan2.order].sort((a, b) => {
        const aPaid = a.budget.type === "paid" ? 1 : 0;
        const bPaid = b.budget.type === "paid" ? 1 : 0;
        if (aPaid !== bPaid) return aPaid - bPaid;
        const aSpec = specialistOrNot(a, classification, request) ? 0 : 1;
        const bSpec = specialistOrNot(b, classification, request) ? 0 : 1;
        if (aSpec !== bSpec) return aSpec - bSpec;
        const aNewFam = triedFamilies.has(a.family) ? 1 : 0;
        const bNewFam = triedFamilies.has(b.family) ? 1 : 0;
        return aNewFam - bNewFam;
      });

      if (order2.length > 0) {
        secondPass = true;
        const left = remainingMs();
        const run2 = await execute({
          backends: order2,
          request: { ...request, need: "quick" },
          kind: classification.kind,
          config: {
            ...deps.config,
            callTimeoutMs: Math.min(deps.config.callTimeoutMs, left),
            deadlineMs: left,
          },
          ledger: deps.ledger,
          snapshot,
          faults: deps.faults,
          now: clock,
        });
        allAttempts = [...allAttempts, ...run2.attempts];
        allSkipped = mergeSkipped(allSkipped, plan2.skipped);
        planOrderIds = [...planOrderIds, ...order2.map((b) => b.id)];
        if (run2.arrivals.length > 0) {
          const pass1ScoreByUrl =
            gateVerdict === null
              ? null
              : new Map(
                  candidates.map((h, i) => [
                    canonicalUrl(h.url),
                    i < gateVerdict!.relevance.length ? gateVerdict!.relevance[i]! : null,
                  ]),
                );
          if (winner === null) winner = run2.winner;

          // Ensure Pass 2 arrivals enter the gate window even when Pass 1 filled `candidateCap`.
          const pass2Unique = mergeHits(combineArrivals(screen.screen(run2.arrivals)), request.after, candidateCap);
          const pass1Pool =
            pass1Applied !== null && !pass1Applied.lowRelevance
              ? candidates.filter((_, i) => {
                  const r = gateVerdict !== null && i < gateVerdict.relevance.length ? gateVerdict.relevance[i]! : null;
                  return r === null || r >= RELEVANCE_DROP_THRESHOLD;
                })
              : candidates;
          if (pass1Pool.length + pass2Unique.length <= candidateCap) {
            candidates = mergeHits([...pass1Pool, ...pass2Unique], request.after, candidateCap);
          } else {
            const pass2Reserve = Math.min(pass2Unique.length, Math.ceil(candidateCap / 2));
            const pass1Budget = Math.max(0, candidateCap - pass2Reserve);
            candidates = mergeHits([...pass1Pool.slice(0, pass1Budget), ...pass2Unique], request.after, candidateCap);
          }

          const gate2 = await runGate();
          if (gate2 !== null) {
            gateVerdict = gate2;
          } else if (gateVerdict !== null && pass1ScoreByUrl !== null) {
            // Preserve Pass 1 gate signals aligned by canonical URL instead of dropping conflict/relevance warnings.
            gateVerdict = {
              ...gateVerdict,
              relevance: candidates.map((h) => pass1ScoreByUrl.get(canonicalUrl(h.url)) ?? null),
            };
          }
        }
      }
    }
  }

  // Reconcile skipped list against backends actually attempted across Pass 1 + Pass 2.
  const askedIds = new Set(allAttempts.map((a) => a.backend.id));
  allSkipped = allSkipped.filter((s) => !askedIds.has(s.backend));

  let hits: Hit[];
  let decisionFlags: DecisionWarningFlags | undefined;
  let droppedHits = 0;

  if (gateVerdict !== null) {
    const applied = applyGateToHits(candidates, gateVerdict, request.maxResults, request.need === "verify" ? familyOf : undefined);
    hits = applied.hits;
    droppedHits = applied.droppedCount;
    decisionFlags = {
      conflict: applied.conflict,
      lowRelevance: applied.lowRelevance,
      sameNameMismatch: applied.sameNameMismatch,
    };
  } else {
    hits = candidates.slice(0, request.maxResults);
  }

  const warnings = warningsFor({
    request,
    classification,
    hits,
    screen: screen.flags(hits),
    winner: winner?.id ?? null,
    attempts: allAttempts.map((a) => ({ backend: a.backend.id, outcome: a.outcome })),
    planOrder: planOrderIds,
    skipped: allSkipped,
    familyOf: (id) => family.get(id) ?? id,
    now: started,
    ...(decisionFlags === undefined ? {} : { decisionFlags }),
  });

  const answeredBy = gateVerdict?.source ?? preDecision?.source;
  const decisionTrace: DecisionTrace | undefined =
    answeredBy !== undefined
      ? {
          provider: answeredBy.provider,
          model: answeredBy.model,
          preClassified: preDecision !== null,
          gated: gateVerdict !== null,
          gateReasons: reasons,
          secondPass,
          answerable: gateVerdict === null ? null : Math.round(gateVerdict.answerable * 1000) / 1000,
          droppedHits,
          latencyMs: Math.round(decisionLatencyMs),
        }
      : undefined;

  return {
    verdict: hits.length > 0 ? "answered" : "not_found_in_asked",
    hits,
    classification,
    coverage: {
      asked: allAttempts.map((a) => ({
        backend: a.backend.id,
        outcome: a.outcome.type,
        latencyMs: a.latencyMs,
        hitCount: a.outcome.type === "hits" ? a.outcome.hits.length : 0,
        hedged: a.hedged,
      })),
      skipped: allSkipped.map((s) => ({ backend: s.backend, reason: s.reason })),
    },
    warnings,
    elapsedMs: clock() - started,
    ...(decisionTrace === undefined ? {} : { decision: decisionTrace }),
  };
}
