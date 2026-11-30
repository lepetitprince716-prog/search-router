// The providers that take a key (SPEC "Keys"): what each adds, its free tier, where a key is made and how a pasted one
// is recognised. `key list`, `doctor` and the onboarding page read this list; key pages and free tiers were checked on
// the vendors' own pages on 2026-11-29.
import type { KeyName } from "./names.ts";

export type ProviderRole = "search" | "read" | "decision";

export interface CatalogEntry {
  /** Shown on the onboarding page and in `doctor`. */
  id: string;
  label: string;
  role: ProviderRole;
  key: KeyName;
  /** False: the provider works without a key, and the key raises its limits. */
  required: boolean;
  adds: string;
  freeTier: string;
  keyPage: string;
  /** A documented prefix that only this provider's keys carry. */
  prefix?: RegExp;
  /** A sign-in flow the onboarding page offers instead of pasting. */
  signIn?: "openrouter";
  /** Backend, reader and decision provider ids the key enables or upgrades. */
  covers: readonly string[];
}

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: "tavily",
    label: "Tavily",
    role: "search",
    key: "TAVILY_API_KEY",
    required: false,
    adds: "Its own credits instead of the shared keyless limit",
    freeTier: "1,000 credits a month, no card",
    keyPage: "https://app.tavily.com/home",
    prefix: /^tvly-/,
    covers: ["tavily"],
  },
  {
    id: "exa",
    label: "Exa",
    role: "search",
    key: "EXA_API_KEY",
    required: true,
    adds: "Search by meaning; best at finding similar things",
    freeTier: "$10 of credit every month",
    keyPage: "https://dashboard.exa.ai/api-keys",
    covers: ["exa"],
  },
  {
    id: "parallel",
    label: "Parallel",
    role: "search",
    key: "PARALLEL_API_KEY",
    required: false,
    adds: "A monthly credit instead of the anonymous limit",
    freeTier: "$5 a month with a card on file",
    keyPage: "https://platform.parallel.ai/",
    covers: ["parallel", "parallel-fetch"],
  },
  {
    id: "tinyfish",
    label: "TinyFish",
    role: "search",
    key: "TINYFISH_API_KEY",
    required: true,
    adds: "Another search index and a third page reader",
    freeTier: "search 30 a minute, reading 1,000 pages a day, no card",
    keyPage: "https://agent.tinyfish.ai/api-keys",
    covers: ["tinyfish", "tinyfish-fetch"],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    role: "search",
    key: "DEEPSEEK_API_KEY",
    required: true,
    adds: "A paid last resort when free backends find nothing",
    freeTier: "none; $0.75 per 1,000 searches from a prepaid balance",
    keyPage: "https://platform.deepseek.com/api_keys",
    covers: ["deepseek"],
  },
  {
    id: "github",
    label: "GitHub",
    role: "search",
    key: "GITHUB_TOKEN",
    required: false,
    adds: "30 searches a minute instead of 10",
    freeTier: "free; a fine-grained token with public read-only access is enough",
    keyPage: "https://github.com/settings/personal-access-tokens/new",
    prefix: /^(?:github_pat_|ghp_)/,
    covers: ["github", "github-issues"],
  },
  {
    id: "stackexchange",
    label: "Stack Exchange",
    role: "search",
    key: "STACKEXCHANGE_KEY",
    required: false,
    adds: "10,000 requests a day instead of 300",
    freeTier: "free; register an app on Stack Apps and generate its key",
    keyPage: "https://stackapps.com/apps/oauth/register",
    covers: ["stackexchange"],
  },
  {
    id: "context7",
    label: "Context7",
    role: "search",
    key: "CONTEXT7_API_KEY",
    required: false,
    adds: "Higher limits for library documentation search",
    freeTier: "1,000 calls a month",
    keyPage: "https://context7.com/dashboard?tab=settings",
    prefix: /^ctx7sk-/,
    covers: ["context7"],
  },
  {
    id: "openalex",
    label: "OpenAlex",
    role: "search",
    key: "OPENALEX_API_KEY",
    required: false,
    adds: "About 1,000 paper searches a day instead of 100",
    freeTier: "free key: $1 of credit a day",
    keyPage: "https://openalex.org/settings/api-key",
    covers: ["openalex"],
  },
  {
    id: "semantic-scholar",
    label: "Semantic Scholar",
    role: "search",
    key: "SEMANTIC_SCHOLAR_API_KEY",
    required: false,
    adds: "Its own pool instead of the shared, often busy one",
    freeTier: "free on request",
    keyPage: "https://www.semanticscholar.org/product/api",
    covers: ["semantic-scholar"],
  },
  {
    id: "baidu",
    label: "Baidu Qianfan",
    role: "search",
    key: "QIANFAN_API_KEY",
    required: true,
    adds: "Baidu's own index for Chinese queries",
    freeTier: "1,500 calls a month, about 50 a day; sign-up needs a mainland China phone number",
    keyPage: "https://console.bce.baidu.com/iam/#/iam/apikey/list",
    prefix: /^bce-v3\//,
    covers: ["baidu"],
  },
  {
    id: "bocha",
    label: "Bocha",
    role: "search",
    key: "BOCHA_API_KEY",
    required: true,
    adds: "Chinese web search as a paid fallback",
    freeTier: "a 1,000-call trial, then CNY 0.036 a call",
    keyPage: "https://open.bochaai.com/api-keys",
    covers: ["bocha"],
  },
  {
    id: "jina",
    label: "Jina Reader",
    role: "read",
    key: "JINA_API_KEY",
    required: false,
    adds: "500 pages a minute instead of 20",
    freeTier: "free key",
    keyPage: "https://jina.ai/api-dashboard/key-manager",
    prefix: /^jina_/,
    covers: ["jina"],
  },
  {
    id: "gemini",
    label: "Gemini Decision 1",
    role: "decision",
    key: "GEMINI_API_KEY",
    required: true,
    adds: "Grades results and settles unsure queries",
    freeTier: "10,000 calls a day; Google may use free-tier inputs to improve its products",
    keyPage: "https://aistudio.google.com/api-keys",
    prefix: /^AIza[0-9A-Za-z_-]{35}$/,
    covers: ["gemini-decision"],
  },
  {
    id: "jev",
    label: "TypeSafe Jev",
    role: "decision",
    key: "JEV_API_KEY",
    required: true,
    adds: "Takes over when Gemini is blocked or resting",
    freeTier: "prepaid credits; no trial credit for new accounts",
    keyPage: "https://console.typesafe.ai/keys",
    covers: ["jev-decision"],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    role: "decision",
    key: "OPENROUTER_API_KEY",
    required: true,
    adds: "Free Decider models as the last fallback",
    freeTier: "free models: 20 a minute, 50 a day (1,000 after buying 10 credits)",
    keyPage: "https://openrouter.ai/settings/keys",
    prefix: /^sk-or-v1-/,
    signIn: "openrouter",
    covers: ["openrouter-decision"],
  },
];

export function catalogEntry(id: string): CatalogEntry | undefined {
  return CATALOG.find((entry) => entry.id === id);
}

/** The catalog entry whose key enables or upgrades `id` (a backend, reader or decision provider). */
export function entryCovering(id: string): CatalogEntry | undefined {
  return CATALOG.find((entry) => entry.covers.includes(id));
}
