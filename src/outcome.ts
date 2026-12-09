// Shared result types. Contract: SPEC.md "Types" and "Response".

export type BackendId = string;

export type Kind = "docs" | "code" | "paper" | "news" | "discussion" | "entity" | "error" | "similar" | "other";
export type Need = "quick" | "verify";

export interface SearchRequest {
  query: string;
  need: Need;
  after: string | null;
  site: string | null;
  newName: string | null;
  maxResults: number;
}

export interface Classification {
  kind: Kind;
  exact: boolean;
  recencyDays: number | null;
  chinese: boolean;
}

export interface Hit {
  title: string;
  url: string;
  snippet: string;
  date: string | null;
  backend: BackendId;
  /** Calibrated relevance probability in [0, 1], present when the decision gate ran. */
  relevance?: number;
}

export type Outcome =
  | { type: "hits"; hits: Hit[] }
  | { type: "empty" }
  | { type: "quota"; resumeAt: number | null; detail: string }
  | { type: "throttled"; retryAfterMs: number | null; detail: string }
  | { type: "rejected"; detail: string }
  | { type: "failed"; transient: boolean; detail: string };

/** Outcomes a backend or the MCP client can report instead of results. */
export type Failure = Extract<Outcome, { type: "quota" | "throttled" | "rejected" | "failed" }>;

/** Bound backend-supplied waits without shortening a normal monthly budget window. */
export const MAX_COOLDOWN_MS = 31 * 86_400_000;

/** A page read in full (SPEC "Backends": reading a page). */
export interface Page {
  url: string;
  title: string | null;
  text: string;
  backend: BackendId;
  /** The reader returned excerpts chosen for relevance, not the whole page. */
  excerpt?: true;
}

/** What a page reader returns: the page, or one of the shared failure outcomes. */
export type ReadOutcome = { type: "page"; page: Page } | Failure;

export type Budget =
  | { type: "unmetered" }
  | { type: "daily"; limit: number }
  | { type: "monthly"; limit: number }
  | { type: "unknown" }
  /** No free allowance: every call costs money. Planned after every free backend and never hedged. */
  | { type: "paid"; usdPerCall: number };

/** What the ledger needs to account for a call: a search backend or a page reader. */
export interface Metered {
  id: BackendId;
  budget: Budget;
  /** Other ledger ids sharing the same free credit pool (e.g. `parallel` and `parallel-fetch`). */
  sharedWith?: readonly BackendId[];
}

export interface Backend {
  id: BackendId;
  family: string;
  specialties: readonly Kind[];
  general: boolean;
  /** Retrieves by meaning only; skipped for `exact` queries when a keyword backend is available. */
  semanticOnly: boolean;
  /** Search quality for general backends (`backends/quality.ts`), `null` for a specialist: it breaks ties in speed. */
  quality: number | null;
  budget: Budget;
  sharedWith?: readonly BackendId[];
  costOf(req: SearchRequest): number;
  enabled(): boolean;
  /** Narrows a specialist within its kinds (SPEC "Specialists"); absent means it fits every query of its kinds. Only on a backend that is not general. */
  fit?(req: SearchRequest, classification: Classification): boolean;
  search(req: SearchRequest, signal: AbortSignal): Promise<Outcome>;
  warm?(): Promise<void>;
}

export type Warning =
  | "single_index"
  | "no_dates"
  | "stale"
  | "quota_degraded"
  | "near_match"
  | "conflict"
  | "low_relevance"
  | "snippet_only"
  | "filtered_spam"
  | "injection_sanitized";

/** Why the decision gate graded a search's candidates (SPEC "Decision API", "When it is called"). */
export type GateReason = "verify" | "new_name" | "weak_match" | "discovered_specialist" | "suspicious";

export interface DecisionTrace {
  /** The provider that answered the gate, or the pre-classification when no gate answered, and its model. */
  provider: string;
  model: string;
  preClassified: boolean;
  gated: boolean;
  /** Why the gate was asked; empty when it was not. */
  gateReasons: GateReason[];
  secondPass: boolean;
  answerable: number | null;
  droppedHits: number;
  latencyMs: number;
}

export interface AskedBackend {
  backend: BackendId;
  outcome: Outcome["type"] | "aborted";
  latencyMs: number;
  hitCount: number;
  /** Started as a hedge beside a call that was still running, not as failover. */
  hedged: boolean;
}

export type SkipReason = "disabled" | "cooldown" | "budget" | "unfit";

export interface SearchResponse {
  verdict: "answered" | "not_found_in_asked";
  hits: Hit[];
  classification: Classification;
  coverage: {
    asked: AskedBackend[];
    skipped: { backend: BackendId; reason: SkipReason }[];
  };
  warnings: Warning[];
  elapsedMs: number;
  /** Answered from the answer cache: coverage and timings are those of the original search. */
  cached?: { ageMs: number };
  /** Present when the decision model ran pre-classification or post-search gating. */
  decision?: DecisionTrace;
}

export const MAX_SNIPPET = 500;
