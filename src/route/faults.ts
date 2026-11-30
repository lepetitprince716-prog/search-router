import type { BackendId, Outcome } from "../outcome.ts";

// Fault injection: `SEARCH_ROUTER_FAULTS="you=quota,parallel=failed"` (SPEC "Fault injection").

export const FAULT_KINDS = ["quota", "throttled", "failed", "empty"] as const;
export type FaultKind = (typeof FAULT_KINDS)[number];
export type Faults = ReadonlyMap<BackendId, FaultKind>;

export type ParsedFaults = { ok: true; faults: Faults } | { ok: false; error: string };

export function parseFaults(text: string | undefined): ParsedFaults {
  const faults = new Map<BackendId, FaultKind>();
  if (text === undefined || text.trim() === "") return { ok: true, faults };
  for (const entry of text.split(",")) {
    const [id, kind, ...rest] = entry.split("=").map((s) => s.trim());
    if (!id || !kind || rest.length > 0) return { ok: false, error: `SEARCH_ROUTER_FAULTS: bad entry "${entry}", expected backend=kind` };
    if (!(FAULT_KINDS as readonly string[]).includes(kind)) {
      return { ok: false, error: `SEARCH_ROUTER_FAULTS: unknown kind "${kind}", expected one of ${FAULT_KINDS.join(", ")}` };
    }
    faults.set(id, kind as FaultKind);
  }
  return { ok: true, faults };
}

export function faultOutcome(kind: FaultKind): Outcome {
  switch (kind) {
    case "quota":
      return { type: "quota", resumeAt: null, detail: "injected fault" };
    case "throttled":
      return { type: "throttled", retryAfterMs: null, detail: "injected fault" };
    case "failed":
      return { type: "failed", transient: true, detail: "injected fault" };
    case "empty":
      return { type: "empty" };
  }
}
