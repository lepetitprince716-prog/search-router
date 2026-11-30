// OpenRouter Decisions (alpha) with the free Perplexity Decider models, System One format.
// Docs: https://openrouter.ai/docs/guides/features/decisions, https://openrouter.ai/docs/limits,
// https://openrouter.ai/docs/api/api-reference/alphadecisions/submit-a-decisions-questions-and-answers-request (read 2026-11-29).
import { classifyHttp, retryAfterMs } from "../backends/mcp.ts";
import { nextUtcMidnight } from "../ledger/budget.ts";
import type { DecisionProvider, ProviderFailure } from "./provider.ts";
import { DEFAULT_OPENROUTER_MODELS } from "./settings.ts";
import { systemOneRequest } from "./systemone.ts";
import type { HttpReply } from "./transport.ts";

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** `metadata.headers["X-RateLimit-Reset"]` is epoch milliseconds; free-tier 429s carry no `Retry-After`. */
function resetWaitMs(metadata: Record<string, unknown> | null, now: number): number | null {
  const headers = asRecord(metadata?.headers);
  if (headers === null) return null;
  const entry = Object.entries(headers).find(([name]) => name.toLowerCase() === "x-ratelimit-reset");
  const reset = Number(entry?.[1]);
  return entry !== undefined && Number.isFinite(reset) && reset > now ? reset - now : null;
}

/** Read by `error.metadata.limit_source`, never by the message text (SPEC "Decision API", "Provider errors"). */
export function openRouterFailure(reply: HttpReply, now: number): ProviderFailure {
  const error = asRecord(asRecord(reply.json)?.error);
  const metadata = asRecord(error?.metadata);
  const message = typeof error?.message === "string" ? error.message : reply.text;
  const detail = `HTTP ${reply.status}: ${message.replace(/\s+/g, " ").trim().slice(0, 160)}`;
  switch (metadata?.limit_source) {
    case "openrouter_free_tier_daily":
      return { type: "quota", resumeAt: nextUtcMidnight(now), detail };
    case "openrouter_free_tier_per_minute":
      return { type: "throttled", retryAfterMs: resetWaitMs(metadata, now) ?? retryAfterMs(reply.headers, now), detail };
    case "upstream_provider_shared_pool":
      return { type: "next-model", detail };
  }
  if (reply.status === 402) {
    const wait = retryAfterMs(reply.headers, now);
    return { type: "quota", resumeAt: wait === null ? null : now + wait, detail };
  }
  return classifyHttp(reply);
}

export const OPENROUTER: DecisionProvider = {
  id: "openrouter",
  ledgerId: "openrouter-decision",
  keyName: "OPENROUTER_API_KEY",
  budget: { type: "unknown" },
  endpoint: "https://openrouter.ai/api/alpha/decisions",
  models: DEFAULT_OPENROUTER_MODELS,
  request: systemOneRequest,
  failure: openRouterFailure,
};
