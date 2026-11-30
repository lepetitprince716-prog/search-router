import type { Backend, Budget, Classification, Hit, Kind, Outcome, SearchRequest } from "../outcome.ts";

// Test doubles shared by plan, executor and search tests. No network.

export const REQUEST: SearchRequest = { query: "q", need: "quick", after: null, site: null, newName: null, maxResults: 8 };

export function classification(over: Partial<Classification> = {}): Classification {
  return { kind: "other", exact: false, recencyDays: null, chinese: false, ...over };
}

export function hit(backend: string, n = 1, date: string | null = null): Hit {
  return { title: `${backend} ${n}`, url: `https://${backend}.example.com/${n}`, snippet: "s", date, backend };
}

export function hits(backend: string, count = 2): Outcome {
  return { type: "hits", hits: Array.from({ length: count }, (_, i) => hit(backend, i + 1)) };
}

export interface FakeSpec {
  id: string;
  family?: string;
  budget?: Budget;
  specialties?: Kind[];
  general?: boolean;
  semanticOnly?: boolean;
  quality?: number | null;
  enabled?: boolean;
  fit?: (req: SearchRequest, classification: Classification) => boolean;
  cost?: number;
  /** Milliseconds before the answer arrives. */
  delayMs?: number;
  outcome?: Outcome;
}

export interface FakeBackend extends Backend {
  calls: number;
  aborted: boolean;
}

/** A backend that answers after `delayMs` and honours its abort signal. */
export function fake(spec: FakeSpec): FakeBackend {
  const b: FakeBackend = {
    id: spec.id,
    family: spec.family ?? spec.id,
    specialties: spec.specialties ?? [],
    general: spec.general ?? true,
    semanticOnly: spec.semanticOnly ?? false,
    quality: spec.quality ?? null,
    budget: spec.budget ?? { type: "unmetered" },
    costOf: () => spec.cost ?? 1,
    enabled: () => spec.enabled ?? true,
    ...(spec.fit === undefined ? {} : { fit: spec.fit }),
    calls: 0,
    aborted: false,
    search(_req, signal) {
      b.calls++;
      const answer = spec.outcome ?? hits(spec.id);
      return new Promise<Outcome>((resolve) => {
        const timer = setTimeout(() => resolve(answer), spec.delayMs ?? 0);
        signal.addEventListener("abort", () => {
          b.aborted = true;
          clearTimeout(timer);
          resolve({ type: "failed", transient: true, detail: "aborted" });
        });
      });
    },
  };
  return b;
}
