import type { Classification, Kind, SearchRequest } from "../outcome.ts";

// The Chinese-language specialists claim every kind, and the query decides: `fit` is `classification.chinese`.

const KIND_SET: Record<Kind, true> = {
  docs: true,
  code: true,
  paper: true,
  news: true,
  discussion: true,
  entity: true,
  error: true,
  similar: true,
  other: true,
};

export const ALL_KINDS: readonly Kind[] = Object.keys(KIND_SET) as Kind[];

export function chineseQuery(_req: SearchRequest, classification: Classification): boolean {
  return classification.chinese;
}
