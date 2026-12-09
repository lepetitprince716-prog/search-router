// GitHub repository search (`github`, code queries that ask for a project) and issue search (`github-issues`, error queries).
// Docs read 2026-11-29: https://docs.github.com/en/rest/search/search, /en/rest/using-the-rest-api/rate-limits-for-the-rest-api,
// /en/rest/using-the-rest-api/troubleshooting-the-rest-api; lexical issue search without a token:
// https://github.blog/changelog/2026-04-02-improved-search-for-github-issues-is-now-generally-available.
// Call shape: GET /search/{repositories,issues}?q&per_page, headers `accept: application/vnd.github+json` and
// `x-github-api-version: 2026-03-10`, `authorization: Bearer` with a token. Both flavours share one search bucket:
// 10 requests a minute keyless, 30 with a token.
// The documented query is "SEARCH_KEYWORD_1 SEARCH_KEYWORD_N QUALIFIER_1 QUALIFIER_N", and its example (`GitHub Octocat
// in:readme`) is described as repositories containing both words, so a word that is not in the repository, the issue or
// its text empties the result: the adapters shape the query first. The same page says a query fails validation (422)
// past 256 characters, not counting operators and qualifiers, or with more than five AND, OR or NOT operators.
import type { Backend, Failure, Outcome, SearchRequest } from "../outcome.ts";
import { projectCue } from "../query/fit.ts";
import { makeHits, objectsIn, truncate, type RawHit } from "./hit.ts";
import { fetchReply, parseJsonBody, warmConnection, type RawReply } from "./http.ts";
import { classifyHttp, retryAfterMs } from "./mcp.ts";

const ENDPOINT = "https://api.github.com/search";
const API_VERSION = "2026-03-10";
const MAX_TEXT_CHARS = 256;
const SECONDARY_LIMIT_WAIT_MS = 60_000;
const REPO_TERMS = 6;
const ISSUE_TERMS = 8;
const BODY_CHARS = 300;

const STOPWORDS = [
  ...["a", "an", "the", "of", "in", "on", "at", "to", "for", "with", "from", "by", "and", "or", "is", "are", "was", "were", "be", "it", "its"],
  ...["this", "that", "these", "those", "i", "me", "my", "we", "our", "you", "your", "do", "does", "did", "how", "what", "why", "when", "while", "which"],
  ...["can", "could", "should", "would", "there", "any", "some", "please", "help"],
];
// Words that state the intent of the search, not its subject: what `projectCue` looks for, and how people ask for a project.
const PROJECT_WORDS = [
  ...["github", "gitlab", "repo", "repos", "repository", "repositories", "library", "libraries", "lib", "libs", "package", "packages"],
  ...["module", "modules", "crate", "crates", "sdk", "sdks", "framework", "frameworks", "project", "projects", "tool", "tools"],
  ...["opensource", "open-source", "implementation", "implementations", "开源", "库", "框架"],
  ...["的", "在", "上", "里", "中", "是", "了", "吗", "呢", "啊", "吧", "找", "给", "要", "我"],
  ...["best", "good", "top", "popular", "simple", "easy", "fast", "lightweight", "find", "finding", "looking", "look", "need", "want"],
  ...["recommend", "recommended", "recommendation", "recommendations", "use", "using", "used", "write", "writing", "written"],
  ...["where", "locate", "point", "give", "show", "get", "tell", "itself", "themselves", "official", "original", "canonical", "upstream", "maintained", "actual"],
];
// Words around an error text that say what the person is doing.
const ISSUE_WORDS = [...["get", "gets", "getting", "got", "fix", "fixing", "fixed", "solve", "solved", "solution", "trying", "tried"], ...["github", "issue", "issues"]];

const REPO_FILLER = new Set([...STOPWORDS, ...PROJECT_WORDS]);
const ISSUE_FILLER = new Set([...STOPWORDS, ...ISSUE_WORDS]);
const OPERATOR = /^(?:AND|OR|NOT)$/;
const QUALIFIER = /^-?(?:language|topic|user|org|repo|stars|forks|in|license|created|pushed|updated|is|state|label|author|archived|fork):\S+$/i;
const PAIR_BEFORE_FOR_TO = new Set(["tool", "tools", "cli", "plugin", "plugins", "extension", "extensions"]);
const SOURCE_NOUN = new Set(["code", "tree", "repo", "repos", "repository", "repositories"]);
const EXCLUSION_START = /^(?:rather\s+than\b|instead\s+of\b|not\b|without\b|except\b|不要|不是|而非|而不是|别给|别要)/i;
const COMPARISON_CLAUSE = /^(?:between\b|for\s+a\s+comparison\s+with\b|compar(?:ing|ed\s+to|ed\s+with)\b|unlike\b|我?在?比较|我?在?对照|我?在?对比|我?用.+做比较|不同于|相比)/i;
const REPO_LOOKUP_CUE = /\b(?:github|gitlab|repo(?:s|sitory|sitories)?|upstream)\b|仓库|主库|上游|源码/i;
const CJK_RUN = /^[\u3400-\u4dbf\u4e00-\u9fff]+$/;
const CJK_AFFIX_PREFIX = /^(?:请帮我找|帮我找一下|帮我找|想找的是|我想找|请给我|找一下|找一个|请找|想找|想要|给我|请问|有没有|有什么|官方的|上游的|开源的|主仓库|源码仓库|官方仓库|开源项目|源代码|仓库|主库|源码|上游|官方|正式|原始|开源|维护|开发|推荐|一个|一种|的)/;
const CJK_AFFIX_SUFFIX = /(?:是哪一个|哪一个|是哪个|在哪里|在哪|哪个|哪儿|源代码|主仓库|源码仓库|官方仓库|开源项目|主库|仓库|源码|上游|官方|开源|本身|自身|地址|链接|页面|网页|项目|工程|工具|插件|框架|引擎|命令|编辑器|维护|开发|实现|的|吗|呢|啊|吧)$/;
const GENERIC_STACK = new Set([
  "python", "rust", "go", "golang", "java", "javascript", "js", "typescript", "ts", "c", "c++", "cpp", "csharp",
  "ruby", "php", "swift", "kotlin", "scala", "zig", "lua", "perl", "shell", "bash", "sql", "html", "css",
  "vue", "react", "svelte", "angular", "node", "nodejs", "deno", "bun", "linux", "windows", "macos", "android", "ios",
  "docker", "kubernetes", "k8s",
]);

interface Shaping {
  filler: ReadonlySet<string>;
  maxTerms: number;
  /** Two-word intent phrases of the project cue ("open source", "implementation of", "tool for"). */
  phrases: boolean;
}

function wordsOf(token: string, stripPossessive = false): string[] {
  return token
    .replace(/[()[\]{}<>,;!?`:]/g, " ")
    .split(/\s+/)
    .map((word) => {
      const trimmed = word.replace(/^[-'’]+|['’.]+$/g, "");
      return stripPossessive ? trimmed.replace(/['’]s$/i, "") : trimmed;
    })
    .filter((word) => word !== "" && !OPERATOR.test(word));
}

function stripCjkAffixes(token: string): string {
  let out = token;
  for (let guard = 0; guard < 8 && out !== ""; guard += 1) {
    const next = out.replace(CJK_AFFIX_PREFIX, "").replace(CJK_AFFIX_SUFFIX, "");
    if (next === out) break;
    out = next;
  }
  return out;
}

function prepareRepoQuery(query: string): string {
  const quotes: string[] = [];
  const masked = query.replace(/"[^"]+"/g, (m) => {
    const idx = quotes.push(m) - 1;
    return ` \u0000${idx}\u0000 `;
  });

  const keptClauses: { text: string; comparison: boolean }[] = [];
  for (const raw of masked.split(/(?:[，。；？！,;\?!\n]+|\.(?=\s|$))/)) {
    const trimmed = raw.trim();
    if (trimmed === "" || EXCLUSION_START.test(trimmed)) continue;
    const positive = trimmed
      .replace(/(?:\s+(?:rather\s+than|instead\s+of)\b|\s+not\s+(?:a|an|the|its|their|my|your|for)\b).*$/i, "")
      .replace(/(?:不要|而不是|而非).*$/, "")
      .trim();
    if (positive === "") continue;
    keptClauses.push({ text: positive, comparison: COMPARISON_CLAUSE.test(positive) });
  }

  const nonComparison = keptClauses.filter((c) => !c.comparison);
  const chosen = nonComparison.length > 0 ? nonComparison : keptClauses;
  const joined = chosen.length > 0 ? chosen.map((c) => c.text).join(" ") : masked;

  // Separate CJK punctuation and CJK<->Latin boundaries outside quoted phrases so GitHub's AND search sees clean terms.
  const separated = joined
    .replace(/[、（）【】《》“”‘’：]/g, " ")
    .replace(/([\u3400-\u4dbf\u4e00-\u9fff])([A-Za-z0-9])/g, "$1 $2")
    .replace(/([A-Za-z0-9])([\u3400-\u4dbf\u4e00-\u9fff])/g, "$1 $2");

  return separated.replace(/\u0000(\d+)\u0000/g, (_, idx) => quotes[Number(idx)] ?? "");
}

/**
 * The search words of a query. GitHub needs every word to match, so words that only state the intent are removed
 * (the original words stay when nothing else would be left); text a person pasted is made safe for the query syntax
 * (colons, brackets, stray quotes, AND/OR/NOT), and the result fits the 256-character limit.
 */
function shape(query: string, shaping: Shaping, repoMode = false): string {
  const input = repoMode ? prepareRepoQuery(query) : query;
  const tokens = input.match(/"[^"]+"|[^\s"]+/g) ?? [];
  const cleaned: string[] = [];
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.startsWith('"') || QUALIFIER.test(token)) {
      cleaned.push(token);
      kept.push(token);
      continue;
    }
    const lower = token.toLowerCase();
    const next = tokens[i + 1]?.toLowerCase();
    if (
      shaping.phrases &&
      ((lower === "open" && next === "source") ||
        (lower === "implementation" && next === "of") ||
        (lower === "source" && next !== undefined && SOURCE_NOUN.has(next)) ||
        ((lower === "point" || lower === "give") && next === "me") ||
        (lower === "link" && next === "to") ||
        ((lower === "looking" || lower === "search") && next === "for") ||
        (PAIR_BEFORE_FOR_TO.has(lower) && (next === "for" || next === "to")))
    ) {
      i += 1;
      continue;
    }
    for (const word of wordsOf(token, repoMode)) {
      cleaned.push(word);
      if (repoMode && CJK_RUN.test(word)) {
        if (shaping.filler.has(word)) continue;
        const core = stripCjkAffixes(word);
        if (core !== "" && !shaping.filler.has(core)) kept.push(core);
        continue;
      }
      if (!shaping.filler.has(word.toLowerCase())) kept.push(word);
    }
  }

  let selected = kept.length > 0 ? kept : cleaned;
  // On explicit repo lookups that already name a non-language Latin project, drop stray Chinese prose so GitHub's
  // strict AND matching does not fail on English-only repositories.
  if (repoMode && REPO_LOOKUP_CUE.test(query)) {
    const hasNamedLatin = selected.some(
      (w) => !w.startsWith('"') && !QUALIFIER.test(w) && /[A-Za-z]/.test(w) && !GENERIC_STACK.has(w.toLowerCase()),
    );
    if (hasNamedLatin && selected.some((w) => !w.startsWith('"') && CJK_RUN.test(w))) {
      const latinOnly = selected.filter((w) => w.startsWith('"') || !CJK_RUN.test(w));
      if (latinOnly.length > 0) selected = latinOnly;
    }
  }

  let text = "";
  for (const word of selected.slice(0, shaping.maxTerms)) {
    const next = text === "" ? word : `${text} ${word}`;
    if (next.length <= MAX_TEXT_CHARS) {
      text = next;
      continue;
    }
    if (text === "") text = word.replaceAll('"', "").slice(0, MAX_TEXT_CHARS);
    break;
  }
  return text;
}

/** The words of a "find me a project" query: `open source rust crate for parsing toml` becomes `rust parsing toml`. */
export function githubRepoText(query: string): string {
  return shape(query, { filler: REPO_FILLER, maxTerms: REPO_TERMS, phrases: true }, true);
}

/** The words of an error text, made safe for the query syntax and cut to what GitHub accepts. */
export function githubIssueText(query: string): string {
  return shape(query, { filler: ISSUE_FILLER, maxTerms: ISSUE_TERMS, phrases: false });
}

type Flavor = "repositories" | "issues";

export function githubUrl(flavor: Flavor, req: SearchRequest): string {
  const text = flavor === "repositories" ? githubRepoText(req.query) : githubIssueText(req.query);
  const qualifiers = flavor === "repositories" ? [] : ["is:issue"];
  if (req.after !== null) qualifiers.push(`${flavor === "repositories" ? "pushed" : "updated"}:>=${req.after}`);
  const params = new URLSearchParams({ q: [text, ...qualifiers].join(" "), per_page: String(Math.min(req.maxResults * 2, 100)) });
  return `${ENDPOINT}/${flavor}?${params}`;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function numberOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseGithubResults(flavor: Flavor, value: unknown, limit: number, options?: { demoteForks?: boolean }): RawHit[] | null {
  const items = (value as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return null;
  const demoteForks = flavor === "repositories" && options?.demoteForks !== false;
  const primary: RawHit[] = [];
  const forks: RawHit[] = [];
  for (const item of objectsIn(items)) {
    const raw = flavor === "repositories" ? repositoryHit(item) : issueHit(item);
    if (raw === null) continue;
    if (demoteForks && item.fork === true) forks.push(raw);
    else primary.push(raw);
    if (!demoteForks && primary.length >= limit * 2) break;
  }
  return demoteForks ? [...primary, ...forks].slice(0, limit * 2) : primary;
}

function snippetOf(facts: readonly string[], text: string): string {
  return [facts.length > 0 ? `${facts.join(", ")}.` : "", text].filter((part) => part !== "").join(" ");
}

function repositoryHit(item: Record<string, unknown>): RawHit | null {
  const stars = numberOf(item.stargazers_count);
  const pushed = typeof item.pushed_at === "string" ? item.pushed_at : item.updated_at;
  const language = textOf(item.language);
  const facts = [
    ...(stars !== null ? [`${stars} stars`] : []),
    ...(language !== "" ? [language] : []),
    ...(item.fork === true ? ["fork"] : []),
    ...(typeof pushed === "string" ? [`last push ${pushed.slice(0, 10)}`] : []),
  ];
  return { title: item.full_name, url: item.html_url, snippet: snippetOf(facts, textOf(item.description)), date: pushed };
}

function issueHit(item: Record<string, unknown>): RawHit | null {
  if (item.pull_request !== undefined) return null;
  const comments = numberOf(item.comments);
  const repo = typeof item.repository_url === "string" ? /\/repos\/([^/]+\/[^/]+)$/.exec(item.repository_url)?.[1] : undefined;
  const title = textOf(item.title);
  const facts = [textOf(item.state), ...(comments !== null ? [`${comments} ${comments === 1 ? "comment" : "comments"}`] : [])].filter((fact) => fact !== "");
  return {
    title: repo === undefined ? title : `${repo}: ${title}`,
    url: item.html_url,
    snippet: snippetOf(facts, truncate(textOf(item.body), BODY_CHARS)),
    date: item.updated_at,
  };
}

/**
 * The failure a rate-limit reply stands for, or null when the generic rules read it right. A secondary rate limit
 * waits `retry-after`, else 60 s; a primary limit (`x-ratelimit-remaining: 0`) waits until `x-ratelimit-reset`.
 */
export function githubFailure(reply: RawReply, now = Date.now()): Failure | null {
  if (reply.status !== 403 && reply.status !== 429) return null;
  const detail = `HTTP ${reply.status}: ${reply.text.replace(/\s+/g, " ").trim().slice(0, 160)}`;
  if (/secondary rate limit/i.test(reply.text)) {
    return { type: "throttled", retryAfterMs: retryAfterMs(reply.headers, now) ?? SECONDARY_LIMIT_WAIT_MS, detail };
  }
  if (reply.headers.get("x-ratelimit-remaining")?.trim() === "0") {
    const reset = Number(reply.headers.get("x-ratelimit-reset"));
    const wait = Number.isFinite(reset) && reset > 0 ? reset * 1000 - now : 0;
    return { type: "throttled", retryAfterMs: wait > 0 ? wait : null, detail };
  }
  return null;
}

async function githubSearch(flavor: Flavor, id: string, req: SearchRequest, signal: AbortSignal, token: string, fetchImpl: typeof fetch): Promise<Outcome> {
  if (req.query.trim() === "" || (flavor === "repositories" ? githubRepoText(req.query) : githubIssueText(req.query)) === "") {
    return { type: "rejected", detail: "no search words in the query" };
  }
  const reply = await fetchReply(githubUrl(flavor, req), {
    fetchImpl,
    signal,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": API_VERSION,
      ...(token === "" ? null : { authorization: `Bearer ${token}` }),
    },
  });
  if (reply.type !== "reply") return reply;
  if (reply.status < 200 || reply.status >= 300) return githubFailure(reply) ?? classifyHttp(reply);
  const body = parseJsonBody(reply.text);
  if (body.type !== "ok") return body;
  const raw = parseGithubResults(flavor, body.value, req.maxResults, { demoteForks: !/\bfork:\S+/i.test(req.query) });
  if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
  const hits = makeHits(raw, id, req.maxResults, req.site);
  return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
}

/** `tokenOf` returns GITHUB_TOKEN from the key store; it is read on every call and only sent as the bearer header. */
export function createGithub(tokenOf: () => string | undefined = () => undefined, fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "github",
    family: "github",
    specialties: ["code"],
    general: false,
    semanticOnly: false,
    quality: null,
    budget: { type: "unmetered" },
    costOf: () => 1,
    enabled: () => true,
    fit: (req) => projectCue(req.query),
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    search: (req, signal) => githubSearch("repositories", "github", req, signal, tokenOf() ?? "", fetchImpl),
  };
}

export function createGithubIssues(tokenOf: () => string | undefined = () => undefined, fetchImpl: typeof fetch = fetch): Backend {
  return {
    id: "github-issues",
    family: "github",
    specialties: ["error"],
    general: false,
    semanticOnly: false,
    quality: null,
    budget: { type: "unmetered" },
    costOf: () => 1,
    enabled: () => true,
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    search: (req, signal) => githubSearch("issues", "github-issues", req, signal, tokenOf() ?? "", fetchImpl),
  };
}
