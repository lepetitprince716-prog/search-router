// The two settings of the decision provider router (SPEC "Decision API", "Providers"): which providers, in what
// order, and which free OpenRouter models. Unset or empty means the default, like every other setting.
import { DECISION_PROVIDER_IDS, isDecisionProviderId, type DecisionProviderId } from "./provider.ts";

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export const DEFAULT_OPENROUTER_MODELS = ["perplexity/pplx-decider-v1.3:free", "perplexity/pplx-decider-flash-v1.3:free"] as const;

const MODEL_ID = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/;

function splitList(name: string, text: string): Parsed<string[]> {
  const items = text.split(",").map((item) => item.trim());
  if (items.every((item) => item === "")) return { ok: false, error: `${name} lists nothing, got "${text}"` };
  if (items.includes("")) return { ok: false, error: `${name} has an empty entry, got "${text}"` };
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item)) return { ok: false, error: `${name} names "${item}" twice` };
    seen.add(item);
  }
  return { ok: true, value: items };
}

/** `SEARCH_ROUTER_DECISION_PROVIDERS`: a comma list of `gemini`, `jev`, `openrouter`; default all three in that order. */
export function parseDecisionProviders(text: string | undefined): Parsed<readonly DecisionProviderId[]> {
  const name = "SEARCH_ROUTER_DECISION_PROVIDERS";
  if (text === undefined || text.trim() === "") return { ok: true, value: DECISION_PROVIDER_IDS };
  const list = splitList(name, text);
  if (!list.ok) return list;
  const ids: DecisionProviderId[] = [];
  for (const item of list.value) {
    if (!isDecisionProviderId(item)) {
      return { ok: false, error: `${name} names an unknown provider "${item}"; known: ${DECISION_PROVIDER_IDS.join(", ")}` };
    }
    ids.push(item);
  }
  return { ok: true, value: ids };
}

/** `SEARCH_ROUTER_OPENROUTER_MODELS`: a comma list of OpenRouter model ids replacing the two free Decider models. */
export function parseOpenRouterModels(text: string | undefined): Parsed<readonly string[]> {
  const name = "SEARCH_ROUTER_OPENROUTER_MODELS";
  if (text === undefined || text.trim() === "") return { ok: true, value: DEFAULT_OPENROUTER_MODELS };
  const list = splitList(name, text);
  if (!list.ok) return list;
  const bad = list.value.find((item) => !MODEL_ID.test(item));
  if (bad !== undefined) return { ok: false, error: `${name} has "${bad}", which is not an OpenRouter model id (vendor/model)` };
  return list;
}
