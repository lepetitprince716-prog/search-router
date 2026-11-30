import type { Budget, ReadOutcome } from "../outcome.ts";

/** One way of turning a URL into page text. Never throws for an expected condition. */
export interface Reader {
  id: string;
  budget: Budget;
  sharedWith?: readonly string[];
  /** False when a required key is missing: the reader is left out. Absent means always enabled. */
  enabled?(): boolean;
  read(url: string, signal: AbortSignal): Promise<ReadOutcome>;
  /** Open connections or sessions ahead of the first read. */
  warm?(): Promise<void>;
}
