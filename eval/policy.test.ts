// Routing policy on a labelled query set (SPEC "Evaluation"): which backend the plan puts first, which searches start a
// specialist beside a general backend, which consult the pre-classifier, and which run the decision gate. The real
// `plan`, `execute` and gate rules run over backends shaped like the registry's; nothing touches the network.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { allBackends } from "../src/backends/registry.ts";
import { gateReasons, shouldConsultPreClassifier } from "../src/decision/engine.ts";
import { createKeyStore } from "../src/keys/store.ts";
import { Ledger, NO_STATE, type LedgerSnapshot } from "../src/ledger/store.ts";
import type { GateReason, Hit, Kind, SearchRequest } from "../src/outcome.ts";
import { classify } from "../src/query/classify.ts";
import { execute } from "../src/route/execute.ts";
import { fake } from "../src/route/fakes.ts";
import { plan, specialistFor } from "../src/route/plan.ts";

interface Case {
  query: string;
  need?: "quick" | "verify";
  newName?: string;
  kind: Kind;
  first: string;
  preclassify: boolean;
  pair: boolean;
  gate: GateReason[];
  hits: [string, string][];
}

const CASES: Case[] = readFileSync(new URL("./policy.jsonl", import.meta.url), "utf8")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as Case);

const NOW = Date.UTC(2026, 10, 29, 12);
// Every key set, so every backend is enabled and the order is the policy's alone.
const BACKENDS = allBackends(createKeyStore({ env: () => "test-key-000", home: "/nonexistent/search-router-eval" }));
// arXiv and Context7 missed in half or more of their recent calls; GitHub issues rarely did; the rest have no history.
const SNAPSHOT: LedgerSnapshot = {
  arxiv: { ...NO_STATE, recentCalls: 10, recentMisses: 6 },
  context7: { ...NO_STATE, recentCalls: 6, recentMisses: 4 },
  "github-issues": { ...NO_STATE, recentCalls: 8, recentMisses: 3 },
};
// The first backend answers in 20 ms, well before the hedge: a second call can only be a paired start.
const CONFIG = { hedgeMs: 400, callTimeoutMs: 4000, deadlineMs: 4500 };

interface Decision {
  kind: Kind;
  first: string;
  specialistFirst: boolean;
  preclassify: boolean;
  pair: boolean;
  gate: GateReason[];
}

async function decide(c: Case): Promise<Decision> {
  const request: SearchRequest = { query: c.query, need: c.need ?? "quick", after: null, site: null, newName: c.newName ?? null, maxResults: 8 };
  const classification = classify(c.query, new Date(NOW));
  const { order } = plan(classification, request, BACKENDS, SNAPSHOT, NOW);
  const first = order[0]!;
  const shaped = order.map((b) =>
    fake({ id: b.id, family: b.family, general: b.general, specialties: [...b.specialties], budget: b.budget, quality: b.quality, semanticOnly: b.semanticOnly, delayMs: 20 }),
  );
  const ledger = new Ledger(":memory:");
  try {
    const run = await execute({ backends: shaped, request, kind: classification.kind, config: CONFIG, ledger, snapshot: SNAPSHOT, faults: new Map() });
    const hits: Hit[] = c.hits.map(([title, snippet], i) => ({ title, snippet, url: `https://example.com/${i}`, date: null, backend: first.id }));
    return {
      kind: classification.kind,
      first: first.id,
      specialistFirst: specialistFor(first, classification, request),
      preclassify: shouldConsultPreClassifier(request, classification),
      // `verify` runs two backend families from the start by design: that second call is not a paired start.
      pair: request.need !== "verify" && run.attempts.length > 1,
      gate: gateReasons(request, hits, []),
    };
  } finally {
    ledger.close();
  }
}

describe("routing policy on the labelled set", () => {
  test("every labelled decision holds, and the totals are these", async () => {
    const decided = await Promise.all(CASES.map(async (c) => ({ query: c.query, ...(await decide(c)) })));
    const label = ({ query, kind, first, preclassify, pair, gate }: Case | (Decision & { query: string })) => ({ query, kind, first, preclassify, pair, gate });
    expect(decided.map(label)).toEqual(CASES.map(label));

    const count = (keep: (d: Decision) => boolean) => decided.filter(keep).length;
    expect({
      queries: decided.length,
      specialistFirst: count((d) => d.specialistFirst),
      preclassify: count((d) => d.preclassify),
      pair: count((d) => d.pair),
      gate: count((d) => d.gate.length > 0),
      weakMatch: count((d) => d.gate.includes("weak_match")),
    }).toEqual({ queries: 26, specialistFirst: 19, preclassify: 8, pair: 6, gate: 4, weakMatch: 2 });
  });
});
