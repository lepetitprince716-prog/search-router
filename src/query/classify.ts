import type { Classification, Kind } from "../outcome.ts";

// Rule-based, no network. Unsure means "other".

interface KindRule {
  kind: Kind;
  pattern: RegExp;
}

// Stable across operating systems: recognise known POSIX/Node error names, not any uppercase E-word.
const ERRNO_CODES = [
  "E2BIG", "EACCES", "EADDRINUSE", "EADDRNOTAVAIL", "EAFNOSUPPORT", "EAGAIN",
  "EAI_AGAIN", "EAI_FAIL", "EAI_NONAME", "EALREADY", "EBADF", "EBADMSG", "EBUSY",
  "ECANCELED", "ECHILD", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EDEADLK",
  "EDESTADDRREQ", "EDOM", "EDQUOT", "EEXIST", "EFAULT", "EFBIG", "EHOSTDOWN", "EHOSTUNREACH",
  "EIDRM", "EILSEQ", "EINPROGRESS", "EINTR", "EINVAL", "EIO", "EISCONN", "EISDIR", "ELOOP",
  "EMFILE", "EMLINK", "EMSGSIZE", "EMULTIHOP", "ENAMETOOLONG", "ENETDOWN", "ENETRESET",
  "ENETUNREACH", "ENFILE", "ENOBUFS", "ENODATA", "ENODEV", "ENOENT", "ENOEXEC",
  "ENOLCK", "ENOLINK", "ENOMEM", "ENOMSG", "ENOPROTOOPT", "ENOSPC", "ENOSR", "ENOSTR",
  "ENOSYS", "ENOTCONN", "ENOTDIR", "ENOTEMPTY", "ENOTRECOVERABLE", "ENOTSOCK", "ENOTSUP",
  "ENOTTY", "ENXIO", "EOPNOTSUPP", "EOVERFLOW", "EOWNERDEAD", "EPERM", "EPIPE",
  "EPROTO", "EPROTONOSUPPORT", "EPROTOTYPE", "ERANGE", "EROFS", "ESHUTDOWN",
  "ESOCKTNOSUPPORT", "ESPIPE", "ESRCH", "ESTALE", "ETIME", "ETIMEDOUT", "ETXTBSY",
  "EWOULDBLOCK", "EXDEV",
];
const E_ERROR_CODE = new RegExp(`\\b(?:E\\d{4}|${ERRNO_CODES.join("|")})\\b`);

/** Ordered: the first matching rule decides the kind. */
export const KIND_RULES: readonly KindRule[] = [
  // Errors first: a stack trace beats any topic word in it.
  { kind: "error", pattern: /\b(?:traceback|stack ?trace|segfault|segmentation fault|core dumped)\b/i },
  // A word boundary cannot follow the colon of "error:" (a space comes next), so the colon forms stand apart.
  { kind: "error", pattern: /\b(?:exception|failed to|cannot find|can't find|undefined is not|is not defined)\b|\b(?:error|fatal|not found|panic):/i },
  { kind: "error", pattern: /\b(?:[A-Z][A-Za-z]*(?:Error|Exception))\b/ },
  { kind: "error", pattern: E_ERROR_CODE }, // includes rustc `error[E0502]`
  // TypeScript `TS2345:` or `error TS2345`, C# `error CS0103`.
  { kind: "error", pattern: /\bTS\d{4,5}:|\berror (?:TS|CS)\d{4,5}\b/ },
  { kind: "error", pattern: /报错|异常|崩溃/ },
  // Similar-to queries.
  { kind: "similar", pattern: /\b(?:similar to|alternatives? to|sites? like|apps? like|tools? like|competitors? (?:of|to)|instead of)\b/i },
  { kind: "similar", pattern: /类似|替代品|平替|相似/ },
  // Papers.
  { kind: "paper", pattern: /\b(?:arxiv|preprint|et al\.?|doi:|peer[- ]reviewed|meta-analysis|literature review|survey (?:paper|of))\b/i },
  { kind: "paper", pattern: /\b(?:paper|papers|study|studies|research|theorem|proof)\b.*\b(?:on|about|of|for)\b/i },
  { kind: "paper", pattern: /\bpapers?[\s.?!]*$/i }, // a query that ends in "paper" or "papers"
  { kind: "paper", pattern: /论文|文献|综述/ },
  // Discussion.
  { kind: "discussion", pattern: /\b(?:reddit|hacker ?news|hn|forum|stack ?overflow|opinions?|thoughts on|experiences? with|anyone (?:tried|used)|worth it|recommend(?:ation)?s?)\b/i },
  // "X vs Y" is not here: comparisons are answered better by general search than by a forum index (seen live:
  // a forum search returned two threads from years back and ended the search).
  { kind: "discussion", pattern: /怎么样|值得吗|评价|讨论/ },
  // News.
  { kind: "news", pattern: /\b(?:news|announced|announces|announcement|breaking|launch(?:es|ed)?|released?(?! notes)|acquires?|acquired|earnings|funding round|layoffs?|lawsuit|outage)\b/i },
  { kind: "news", pattern: /新闻|发布|宣布|融资|收购/ },
  // Code.
  { kind: "code", pattern: /\b(?:github|gitlab|source code|open[- ]source|repo(?:sitory)?|library|crate|npm|pypi|implementation of|code example|snippet|boilerplate|sdk)\b/i },
  { kind: "code", pattern: /\b(?:how (?:do|to|can) (?:i|you)? ?(?:implement|write|parse|build))\b/i },
  { kind: "code", pattern: /源码|开源|代码示例|库/ },
  // Docs.
  { kind: "docs", pattern: /\b(?:docs?|documentation|api reference|reference|tutorial|guide|manual|changelog|release notes|migration|configuration|how to|syntax|cheat ?sheet)\b/i },
  { kind: "docs", pattern: /文档|教程|用法|配置|指南/ },
  // Entities.
  { kind: "entity", pattern: /\b(?:who is|who was|what is|what are|wikipedia|biography|founder of|ceo of|capital of|definition of|meaning of|born in)\b/i },
  { kind: "entity", pattern: /是什么|是谁|什么是|简介|百科/ },
];

interface RecencyRule {
  pattern: RegExp;
  days: number;
}

export const RECENCY_RULES: readonly RecencyRule[] = [
  { pattern: /\b(?:today|right now|breaking|tonight|just (?:released|announced))\b|今天|刚刚|此刻/i, days: 1 },
  { pattern: /\byesterday\b|昨天/i, days: 2 },
  { pattern: /\bthis week\b|\bpast week\b|\blast week\b|本周|这周|上周/i, days: 7 },
  { pattern: /\bthis month\b|\bpast month\b|\blast month\b|本月|这个月|上个月/i, days: 31 },
  { pattern: /\b(?:latest|newest|recent(?:ly)?|current|up[- ]to[- ]date|new)\b|最新|最近|近期/i, days: 30 },
  { pattern: /\bthis year\b|今年/i, days: 365 },
];

const CJK = /[㐀-䶿一-鿿぀-ヿ가-힯]/gu;
const LATIN = /[A-Za-z]/g;
const ENGLISH_CUE = /\bin english\b|\benglish (?:docs?|sources?|pages?)\b|英文|英语/i;

export const EXACT_PATTERNS: readonly RegExp[] = [
  /"[^"]{2,}"/, // quoted phrase
  /“[^”]{2,}”/,
  /\b[a-z0-9]+(?:_[a-z0-9]+)+\b/, // snake_case
  /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/, // SCREAMING_SNAKE
  /\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Z])[a-z][A-Za-z0-9]*\b/, // camelCase with a digit; plain camelCase (macOS, iPhone) is a name, not a string to match
  /\bv?\d+\.\d+(?:\.\d+)+\b/, // dotted version with 3+ parts
  /\b[A-Za-z_]\w*(?:\.[A-Za-z_]\w*){2,}\b/, // dotted identifier
  E_ERROR_CODE,
  /\b0x[0-9a-f]{4,}\b/i,
  /\b[A-Z]{2,5}-\d{3,}\b/, // ORA-00942
  /\bTS\d{4}\b/,
  /\bat \S+ \(.*:\d+:\d+\)/, // JS stack frame
  /File ".*", line \d+/, // Python stack frame
  /\bTraceback \(most recent call last\)/,
  /\w+::\w+/, // C++/Rust paths
  /\b\w+\(\)/, // function call fragment
];

const YEAR = /\b(20\d{2})\b/g;

export function classify(query: string, now: Date): Classification {
  return {
    kind: kindOf(query),
    exact: EXACT_PATTERNS.some((p) => p.test(query)),
    recencyDays: recencyDaysOf(query, now),
    chinese: isChinese(query),
  };
}

function kindOf(query: string): Kind {
  for (const rule of KIND_RULES) if (rule.pattern.test(query)) return rule.kind;
  return "other";
}

function recencyDaysOf(query: string, now: Date): number | null {
  const found: number[] = [];
  for (const rule of RECENCY_RULES) if (rule.pattern.test(query)) found.push(rule.days);
  const thisYear = now.getUTCFullYear();
  for (const m of query.matchAll(YEAR)) {
    const year = Number(m[1]);
    if (year === thisYear) found.push(365);
    else if (year === thisYear - 1) found.push(730);
  }
  return found.length === 0 ? null : Math.min(...found);
}

function isChinese(query: string): boolean {
  if (ENGLISH_CUE.test(query)) return false;
  const cjk = query.match(CJK)?.length ?? 0;
  const latin = query.match(LATIN)?.length ?? 0;
  return cjk >= 2 && cjk >= latin;
}
