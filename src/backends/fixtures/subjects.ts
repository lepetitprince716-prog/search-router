// What `record.ts` records and `fixtures.test.ts` replays: each subject is a real adapter built around a given
// `fetch`, run once on one input. Nothing here touches the network by itself.
import { probeDecisionProvider } from "../../decision/router.ts";
import type { DecisionProviderId } from "../../decision/provider.ts";
import type { KeyName } from "../../keys/names.ts";
import type { KeyStore } from "../../keys/store.ts";
import type { Backend, SearchRequest } from "../../outcome.ts";
import { createJinaReader } from "../../read/jina.ts";
import { createParallelFetchReader, MCP_URL as PARALLEL_FETCH_MCP_URL } from "../../read/parallel-fetch.ts";
import type { Reader } from "../../read/reader.ts";
import { createTinyfishFetchReader } from "../../read/tinyfish-fetch.ts";
import { createArxiv } from "../arxiv.ts";
import { createContext7 } from "../context7.ts";
import { createExa } from "../exa.ts";
import { createGithub, createGithubIssues } from "../github.ts";
import { createHn } from "../hn.ts";
import { McpClient } from "../mcp.ts";
import { createOpenAlex } from "../openalex.ts";
import { createParallel, MCP_URL as PARALLEL_MCP_URL } from "../parallel.ts";
import { createPkgGo } from "../pkg-go.ts";
import { createSemanticScholar } from "../semantic-scholar.ts";
import { createStackExchange } from "../stackexchange.ts";
import { createTavilyKeyless, MCP_HEADERS as TAVILY_KEYLESS_HEADERS, MCP_URL as TAVILY_KEYLESS_URL } from "../tavily-keyless.ts";
import { createTavily } from "../tavily.ts";
import { createTinyfish } from "../tinyfish.ts";
import { createYou, MCP_URL as YOU_MCP_URL } from "../you.ts";
import type { Observed } from "./fixture.ts";

export type Feature = "backends" | "read" | "decision";
type KeyOf = (name: KeyName) => string | undefined;

export interface Subject {
  /** The directory the fixtures go to: `src/<feature>/fixtures/<subject>/`. */
  feature: Feature;
  /** The keys the adapter is handed; a subject without keys runs keyless even when one is set. */
  keys: readonly KeyName[];
  run(fetchImpl: typeof fetch, keyOf: KeyOf, input: string, signal: AbortSignal): Promise<Observed>;
}

/** Subjects that are never recorded: they cost money per call or need a key this project does not hold. */
export const NOT_RECORDED: Readonly<Record<string, string>> = {
  deepseek: "paid per call",
  "jev-decision": "prepaid credits",
  baidu: "needs a key from a mainland China account",
  bocha: "paid after a trial pack",
};

export function request(query: string): SearchRequest {
  return { query, need: "quick", after: null, site: null, newName: null, maxResults: 5 };
}

function searchWith(make: (fetchImpl: typeof fetch, keyOf: KeyOf) => Backend, keys: readonly KeyName[] = []): Subject {
  return {
    feature: "backends",
    keys,
    async run(fetchImpl, keyOf, input, signal) {
      const outcome = await make(fetchImpl, keyOf).search(request(input), signal);
      return outcome.type === "hits" ? { type: "hits", count: outcome.hits.length } : { type: outcome.type };
    },
  };
}

function readWith(make: (fetchImpl: typeof fetch, keyOf: KeyOf) => Reader, keys: readonly KeyName[] = []): Subject {
  return {
    feature: "read",
    keys,
    async run(fetchImpl, keyOf, input, signal) {
      const outcome = await make(fetchImpl, keyOf).read(input, signal);
      return outcome.type === "page" ? { type: "page", count: outcome.page.text.length } : { type: outcome.type };
    },
  };
}

function decisionProbe(id: DecisionProviderId, key: KeyName): Subject {
  return {
    feature: "decision",
    keys: [key],
    async run(fetchImpl, keyOf, _input, signal) {
      const result = await probeDecisionProvider(id, storeOf(keyOf), { fetchImpl, signal });
      return result.ok ? { type: "answered" } : { type: "failed" };
    },
  };
}

/** The decision code takes a key store; the subjects take a lookup. */
export function storeOf(keyOf: KeyOf): KeyStore {
  return {
    get: keyOf,
    status: (name) => ({ name, source: keyOf(name) === undefined ? "unset" : "env", length: keyOf(name)?.length ?? 0 }),
    statuses: () => [],
    path: "",
  };
}

const mcp = (url: string, session: boolean, fetchImpl: typeof fetch, headers?: Readonly<Record<string, string>>) =>
  new McpClient({ url, session, fetchImpl, ...(headers === undefined ? {} : { headers }) });

export const SUBJECTS: Readonly<Record<string, Subject>> = {
  hn: searchWith((f) => createHn(f)),
  arxiv: searchWith((f) => createArxiv(f)),
  "semantic-scholar": searchWith((f, k) => createSemanticScholar(() => k("SEMANTIC_SCHOLAR_API_KEY"), f), ["SEMANTIC_SCHOLAR_API_KEY"]),
  openalex: searchWith((f, k) => createOpenAlex(() => k("OPENALEX_API_KEY"), f), ["OPENALEX_API_KEY"]),
  stackexchange: searchWith((f, k) => createStackExchange(() => k("STACKEXCHANGE_KEY"), f), ["STACKEXCHANGE_KEY"]),
  github: searchWith((f, k) => createGithub(() => k("GITHUB_TOKEN"), f), ["GITHUB_TOKEN"]),
  "github-issues": searchWith((f, k) => createGithubIssues(() => k("GITHUB_TOKEN"), f), ["GITHUB_TOKEN"]),
  context7: searchWith((f, k) => createContext7(() => k("CONTEXT7_API_KEY"), f), ["CONTEXT7_API_KEY"]),
  "context7-keyless": searchWith((f) => createContext7(() => undefined, f)),
  "pkg-go": searchWith((f) => createPkgGo(f)),
  tavily: searchWith((f, k) => createTavily(() => k("TAVILY_API_KEY"), f), ["TAVILY_API_KEY"]),
  exa: searchWith((f, k) => createExa(() => k("EXA_API_KEY"), f), ["EXA_API_KEY"]),
  tinyfish: searchWith((f, k) => createTinyfish(() => k("TINYFISH_API_KEY"), f), ["TINYFISH_API_KEY"]),
  parallel: searchWith((f, k) => createParallel(() => k("PARALLEL_API_KEY"), mcp(PARALLEL_MCP_URL, true, f), f), ["PARALLEL_API_KEY"]),
  "parallel-keyless": searchWith((f) => createParallel(() => undefined, mcp(PARALLEL_MCP_URL, true, f), f)),
  you: searchWith((f) => createYou(mcp(YOU_MCP_URL, false, f))),
  "tavily-keyless": searchWith((f) => createTavilyKeyless(mcp(TAVILY_KEYLESS_URL, false, f, TAVILY_KEYLESS_HEADERS))),
  jina: readWith((f, k) => createJinaReader(() => k("JINA_API_KEY"), f), ["JINA_API_KEY"]),
  "parallel-fetch": readWith((f, k) => createParallelFetchReader(() => k("PARALLEL_API_KEY"), mcp(PARALLEL_FETCH_MCP_URL, true, f), f), ["PARALLEL_API_KEY"]),
  "parallel-fetch-keyless": readWith((f) => createParallelFetchReader(() => undefined, mcp(PARALLEL_FETCH_MCP_URL, true, f), f)),
  "tinyfish-fetch": readWith((f, k) => createTinyfishFetchReader(() => k("TINYFISH_API_KEY"), f), ["TINYFISH_API_KEY"]),
  "gemini-decision": decisionProbe("gemini", "GEMINI_API_KEY"),
  "openrouter-decision": decisionProbe("openrouter", "OPENROUTER_API_KEY"),
};
