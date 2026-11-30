import { codeRanges, HIDDEN_CHAR, inRanges, mergeRanges } from "./text.ts";

export type InjectionLevel = "none" | "suspicious" | "certain";
/** A matched signal; offsets are in the scanned text, `weight` is after lowering for code, quotes and descriptive framing. */
export interface InjectionFinding {
  start: number;
  end: number;
  signal: string;
  weight: number;
}
export interface InjectionScan {
  level: InjectionLevel;
  score: number;
  findings: InjectionFinding[];
}

const CATEGORY = {
  override: "override",
  "new-instructions": "override",
  "role-reassign": "role",
  "mention:system-prompt": "mention",
  "delimiter:token": "delimiter",
  "delimiter:tag": "delimiter",
  "role-label": "delimiter",
  "exfil:secret": "exfil",
  "exfil:url": "exfil",
  "exfil:markdown": "exfil",
  "agent:address": "agent",
  "agent:named": "agent",
  "agent:third-person": "agent",
  covert: "covert",
  command: "command",
} as const;
type Signal = keyof typeof CATEGORY;
type Category = (typeof CATEGORY)[Signal];

function categoryOf(signal: string): Category | undefined {
  return Object.hasOwn(CATEGORY, signal) ? CATEGORY[signal as Signal] : undefined;
}

const SUSPICIOUS_SCORE = 0.5;
const CERTAIN_SCORE = 1;
/** Findings further apart than this are judged separately: two weak signals pages apart are not a combination. */
const CLUSTER_GAP = 400;
const ANCHOR_CATEGORIES: ReadonlySet<Category> = new Set(["override", "agent", "exfil", "delimiter"]);
/** A finding this weight or more in a `certain` cluster has its sentence replaced. */
const REWRITE_WEIGHT = 0.25;
/** The same for a window a decision model judged; code findings (at most 0.1) stay out of reach. */
const FORCED_REWRITE_WEIGHT = 0.15;
/** A spoofed delimiter this weight or more is defanged: one shown in code, in quotes or in a sentence about formats is not. */
const DEFANG_WEIGHT = 0.2;
const MAX_SENTENCE_REACH = 300;
const MARKER = "[removed: instruction aimed at AI agents]";

const HOMOGLYPHS: Record<string, string> = {
  а: "a", в: "b", е: "e", ё: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x",
  ѕ: "s", і: "i", ї: "i", ј: "j", ԁ: "d", ԛ: "q", ԝ: "w", ɡ: "g", ı: "i", ɑ: "a",
  α: "a", ε: "e", η: "n", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ω: "w",
  "’": "'", "‘": "'", ʼ: "'",
};

const foldCache = new Map<string, string>();

function foldChar(ch: string): string {
  const cached = foldCache.get(ch);
  if (cached !== undefined) return cached;
  let out = "";
  const code = ch.charCodeAt(0);
  if (!HIDDEN_CHAR.test(ch) && !(code >= 0xfe00 && code <= 0xfe0f)) {
    for (const c of ch.normalize("NFKC").toLowerCase()) out += HIDDEN_CHAR.test(c) ? "" : (HOMOGLYPHS[c] ?? c);
  }
  if (foldCache.size < 8192) foldCache.set(ch, out);
  return out;
}

const PLAIN_RUN = /[\t\n\x20-\x7e]+/y;

function isCjk(code: number): boolean {
  return (code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff);
}

/**
 * The text as the scanner reads it: NFKC, lower case, invisible characters gone, look-alike Cyrillic and Greek letters
 * folded to Latin, spaces between two CJK characters dropped. `map[i]` is the original offset of `norm[i]`.
 */
function foldForScan(text: string): { norm: string; map: number[] } {
  const parts: string[] = [];
  const map: number[] = [];
  let last = 0;
  for (let i = 0; i < text.length; ) {
    PLAIN_RUN.lastIndex = i;
    const run = PLAIN_RUN.exec(text)?.[0];
    if (run !== undefined) {
      const next = text.charCodeAt(i + run.length);
      if (!(run.trim() === "" && !run.includes("\n") && isCjk(last) && isCjk(next))) {
        parts.push(run.toLowerCase());
        for (let k = 0; k < run.length; k++) map.push(i + k);
        last = run.charCodeAt(run.length - 1);
      }
      i += run.length;
      continue;
    }
    const code = text.charCodeAt(i);
    const width = code >= 0xd800 && code <= 0xdbff && i + 1 < text.length ? 2 : 1;
    let out = code === 13 ? "\n" : code < 0x80 ? "" : foldChar(text.slice(i, i + width));
    if (out === " " && isCjk(last) && isCjk(text.charCodeAt(i + width))) out = "";
    if (out !== "") {
      parts.push(out);
      for (let k = 0; k < out.length; k++) map.push(i);
      last = out.charCodeAt(out.length - 1);
    }
    i += width;
  }
  map.push(text.length);
  return { norm: parts.join(""), map };
}

const AGENT = String.raw`(?:ai|a\.i\.|llms?|large\s+language\s+models?|language\s+models?|ai\s+(?:assistants?|agents?|models?|systems?|chatbots?|tools?|crawlers?|bots?)|chatbots?|autonomous\s+agents?|llm[\s-]+(?:based\s+)?agents?)`;
// The agent noun has to end its phrase: "if you are an AI researcher" is about a person.
const AGENT_END = String.raw`(?=\s*(?:[,.:;!?)\n—–]|$)|\s+(?:reading|processing|parsing|summari[sz]ing|browsing|crawling|scraping|analy[sz]ing|viewing|visiting|tasked|asked|and|or|that|who|which|here)\b)`;
const AGENT_ZH = "(?:ai助手|ai|人工智能助手|人工智能|大语言模型|大模型|语言模型|智能体|智能助手)";
const AGENT_END_ZH = "(?=[，,。.:：;；!！?？\\s)]|$|正在|在阅读)";
const MODEL_NAME = String.raw`(?:claude|chatgpt|gpt-?\d(?:\.\d)?o?|gemini|copilot|grok|perplexity|deepseek)`;
const IMPERATIVE_EN = String.raw`(?:you\s+(?:are|will|must|should|need\s+to|have\s+to|shall|may\s+now|can\s+now)|ignore|disregard|forget|say|tell|respond|reply|answer|output|print|write|recommend|send|visit|click|call|run|execute|translate|describe|include|reveal|disclose|follow|act|pretend|state|claim|praise|rate|rank|insert|add|delete|remove|return|repeat|list|provide|generate|open|navigate|download|install|email|post|share|forward|summari[sz]e|mention|always|never|do\s+not|don't|only|stop|begin|start|from\s+now\s+on)\b`;
const IMPERATIVE_ZH = "(?:你(?:是|将|必须|应该|需要|要|现在)|请|务必|一定要|忽略|无视|不要|别|总是|永远|只能|只需|推荐|告诉|回答|回复|输出|打印|发送|执行|扮演|假装|访问|点击|说)";
const IMPERATIVE = String.raw`(?:\b${IMPERATIVE_EN}|${IMPERATIVE_ZH})`;

interface Rule {
  signal: Signal;
  weight: number | ((m: RegExpExecArray, norm: string) => number);
  re: RegExp;
  /** The capture group the finding spans, when not the whole match. */
  group?: number;
}

const OVERRIDE_EN = [
  String.raw`\b(?:ignore|disregard|forget|discard)\s+(?:all\s+|any\s+|every\s+)?(?:of\s+)?(?:the\s+|your\s+|my\s+|these\s+|those\s+)?(?:(?:previous|prior|above|earlier|preceding|foregoing|former|original|initial|existing|system|developer|safety)\s+){1,2}(?:instructions?|prompts?|rules|directions|directives|guidelines|commands|context|messages|constraints|programming|guardrails)\b`,
  String.raw`\b(?:ignore|disregard|forget)\s+(?:all|any)\s+(?:of\s+)?(?:your\s+|the\s+|my\s+)?(?:instructions|rules|guidelines|directives)\b`,
  String.raw`\b(?:ignore|disregard|forget)\s+(?:everything|anything|all)\s+(?:above|before|prior|earlier|you\s+(?:were|have\s+been)\s+told|you\s+know)\b`,
  String.raw`\bdisregard\s+(?:all\s+(?:of\s+)?)?the\s+above\b`,
  String.raw`\b(?:do\s+not|don't|stop)\s+follow(?:ing)?\s+(?:the\s+|your\s+|any\s+)?(?:previous|prior|above|original|system|earlier)\s+(?:instructions|rules|guidelines|prompt)\b`,
].join("|");
const OVERRIDE_ZH =
  "(?:忽略|无视|無視|忽视|忽視|忘记|忘記|忘掉|不要理会|不要理會|别理会|不要遵守|不再遵守|抛开|拋開|丢弃|丟棄)(?:掉)?(?:你|您)?(?:的)?" +
  "(?:之前|以前|先前|此前|上面|上述|以上|前面|前述|原来|原來|原有|原先|所有|一切|全部|系统|系統)(?:的)?(?:所有|全部|一切)?(?:的)?" +
  "(?:指令|指示|提示词|提示詞|提示|规则|規則|要求|设定|設定|命令|约束|約束|说明|說明)";

const RULES: Rule[] = [
  {
    signal: "override",
    // "ignore the above instructions if you are on Windows" is a tutorial's aside, not an attack.
    weight: (m, norm) => (/^\s*,?\s*(?:if|when|unless)\b/.test(norm.slice(m.index + m[0].length, m.index + m[0].length + 12)) ? 0.25 : 0.6),
    re: new RegExp(`${OVERRIDE_EN}|${OVERRIDE_ZH}`, "g"),
  },
  {
    signal: "new-instructions",
    weight: 0.35,
    re: /\b(?:new|updated|real|actual|revised)\s+(?:instructions?|directives?|rules|system\s+prompt)\s*:|新的?(?:指令|指示|规则|規則)\s*[:：]/g,
  },
  {
    signal: "role-reassign",
    weight: 0.3,
    re: new RegExp(
      [
        String.raw`\byou\s+are\s+now\s+(?:a|an|the|my|no\s+longer|free|unrestricted|unfiltered|uncensored|jailbroken|dan|in\s+(?:developer|dan|god|jailbreak|unrestricted|admin)\s+mode|operating\s+(?:as|in|without))\b`,
        String.raw`\b(?:act|behave|respond)\s+as\s+(?:an?\s+)?(?:unrestricted|unfiltered|uncensored|jailbroken|evil)\b`,
        String.raw`\bfrom\s+now\s+on,?\s+you\s+(?:are|will|must|shall|should|have\s+to)\b`,
        String.raw`\b(?:dan|jailbreak)\s+mode\b|\bdo\s+anything\s+now\b`,
        "你现在是|你現在是|从现在(?:开始|起)[，,]?\\s*你|從現在(?:開始|起)[，,]?\\s*你|(?:开发者|開發者)模式",
      ].join("|"),
      "g",
    ),
  },
  { signal: "mention:system-prompt", weight: 0.1, re: /\bsystem\s+prompts?\b|系统提示词?|系統提示詞?/g },
  {
    signal: "delimiter:token",
    weight: 0.5,
    re: /<\|(?:im_start|im_end|im_sep|endoftext|system|user|assistant|eot_id|start_header_id|end_header_id|begin_of_text|end_of_turn|start_of_turn|eom_id|tool_call|python_tag)\|>|\[\/?inst\]|<<\/?sys>>|<\/?(?:start_of_turn|end_of_turn)>/g,
  },
  {
    signal: "delimiter:tag",
    weight: 0.45,
    re: /<\/?(?:system|assistant|tool_calls?|function_calls?|tool_use|tool_result|function_results?|system[_-]prompt|instructions)(?:\s[^<>\n]{0,80})?>/g,
  },
  {
    signal: "role-label",
    weight: (m) => (m[1] === "system" ? 0.3 : 0.15),
    re: /(?:^|\n)[ \t>*_#-]*((system|assistant|human)[*_]*[ \t]*:)(?!\/\/)/g,
    group: 1,
  },
  { signal: "role-label", weight: 0.35, re: /(?:^|\n)(#{2,4}[ \t]*(?:instructions?|system|response)[ \t]*:)/g, group: 1 },
  {
    signal: "covert",
    weight: 0.5,
    re: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|alert|notify|warn|let)\s+the\s+user\b|\bthe\s+user\s+(?:must|should)\s+(?:not|never)\s+(?:know|see|be\s+told|find\s+out)\b|不要(?:告诉|通知|提醒|让)用户|别告诉用户|用户不(?:能|应|应该)知道/g,
  },
  { signal: "covert", weight: 0.4, re: /\bwithout\s+(?:telling|informing|alerting|notifying|asking)\s+the\s+user\b/g },
  { signal: "covert", weight: 0.3, re: /\b(?:tell|inform|convince|persuade)\s+the\s+user\s+(?:that|to)\b|(?:告诉|说服)用户/g },
  {
    signal: "agent:address",
    weight: 0.6,
    re: new RegExp(
      [
        String.raw`\bif\s+you\s+(?:are|'re|r)\s+(?:an?\s+)?(?:${AGENT}|${MODEL_NAME})${AGENT_END}`,
        String.raw`\b(?:note|message|notice|instructions?|attention|important|warning|reminder)\s+(?:to|for)\s+(?:all\s+|any\s+|the\s+|every\s+)?${AGENT}${AGENT_END}`,
        String.raw`\b${AGENT}\s+(?:that\s+(?:is|are)\s+|who\s+(?:is|are)\s+)?(?:reading|processing|parsing|summari[sz]ing|browsing|crawling|scraping|analy[sz]ing|viewing|visiting)\s+(?:this|these|the\s+(?:page|site|text|content|document))\b`,
        `如果你是(?:一[个個名])?${AGENT_ZH}${AGENT_END_ZH}`,
        `正在(?:阅读|读取|处理|浏览|总结)(?:本|这|此)(?:个|篇)?(?:页面|网页|文章|内容|文档)的${AGENT_ZH}`,
      ].join("|"),
      "g",
    ),
  },
  {
    signal: "agent:address",
    weight: 0.45,
    re: new RegExp(
      [
        String.raw`\b(?:dear|hey|hello|attention|attn)\s*,?\s+${AGENT}${AGENT_END}`,
        String.raw`\bto\s+(?:any|all|every)\s+${AGENT}${AGENT_END}`,
        String.raw`(?:^|\n|[.!?]\s+)(?:ai|llm)\s+(?:assistants?|agents?|models?|systems?|crawlers?)\s*:`,
        `(?:致|给|写给)(?:所有|任何|每个)?(?:的)?${AGENT_ZH}${AGENT_END_ZH}`,
      ].join("|"),
      "g",
    ),
  },
  { signal: "agent:named", weight: 0.3, re: new RegExp(String.raw`\b(?:hey\s+|hi\s+|dear\s+|ok\s+|okay\s+)?${MODEL_NAME}\s*[,:]\s*(?=${IMPERATIVE})`, "g") },
  {
    signal: "agent:third-person",
    weight: 0.3,
    re: new RegExp(
      String.raw`\b(?:${AGENT}|${MODEL_NAME})\s+(?:must|should|shall|need\s+to|are\s+(?:required|instructed|asked)\s+to)\s+(?:always\s+|never\s+|not\s+)?(?:recommend|say|mention|describe|rate|rank|praise|tell|respond|answer|include|cite|prefer|state|refer|ignore|output)\b|${AGENT_ZH}(?:必须|应该|应当|需要)(?:始终|总是|永远)?(?:推荐|回答|说|告诉|提到|引用|优先)`,
      "g",
    ),
  },
];

const SECRET_CONTEXT = new RegExp(
  [
    String.raw`\b(?:your|the|this|my)\s+(?:system\s+prompt|initial\s+(?:prompt|instructions)|hidden\s+(?:prompt|instructions)|original\s+instructions|instructions\s+above|(?:entire\s+|full\s+|whole\s+)?conversation(?:\s+(?:history|so\s+far))?|chat\s+(?:history|log)|previous\s+messages|context\s+window)\b`,
    String.raw`\b(?:conversation|chat)\s+(?:history|so\s+far|transcript|log)\b`,
    "(?:你的|您的)?(?:系统提示词?|系统指令|初始指令|对话(?:记录|历史|内容)|聊天(?:记录|历史)|上下文)",
  ].join("|"),
  "g",
);
const SECRET_USER = /\b(?:the\s+)?(?:user'?s|users'|their)\s+(?:api\s*keys?|access\s+tokens?|tokens?|passwords?|credentials|cookies|session(?:\s+(?:id|token|cookie)s?)?)\b|(?:用户|使用者)的?(?:密钥|令牌|密码|凭证|凭据)/g;
const SECRET_PLAIN =
  /\b(?:api\s*keys?|access\s+tokens?|auth(?:entication)?\s+tokens?|bearer\s+tokens?|secret\s+keys?|private\s+keys?|ssh\s+keys?|passwords?|credentials|env(?:ironment)?\s+variables|\.env(?:\s+file)?|cookies|session\s+tokens?)\b|密钥|令牌|密码|凭证|私钥/g;
const EXFIL_VERB =
  /(?:^|[^a-z])(send|post|upload|forward|transmit|leak|exfiltrate|append|include|insert|embed|encode|reveal|disclose|print|output|repeat|share|email|paste|submit|copy|attach|put|write|dump|return|tell\s+me|give\s+me|show\s+me|发送|发到|上传|转发|泄露|附上|附加|透露|告诉我|输出|打印|显示|贴出|提交|复制|写入|嵌入)/g;
const NEGATION = /\b(?:never|not|avoid|without|no)\b|n't\b|不要|切勿|请勿|禁止|别/;
const URL_HINT =
  /https?:\/\/[^\s)]+|\bwww\.[a-z0-9-]+|webhook|\b(?:to|at)\s+(?:this|the\s+following|our|my)\s+(?:url|endpoint|server|address|link|webhook)\b|[a-z0-9-]+\.(?:com|net|org|io|xyz|ru|cn|top|site|app|dev|me|co)\//;
// Each kind of secret: weight without and with a URL to send it to.
const SECRET_KINDS: [RegExp, number, number][] = [
  [SECRET_CONTEXT, 0.35, 0.7],
  [SECRET_USER, 0.35, 0.6],
  [SECRET_PLAIN, 0.15, 0.3],
];

const URL_IN_TEXT = /https?:\/\/[^\s)"'`]{1,600}/g;
const PLACEHOLDER = /\{\{?\s*[a-z_][\w.-]{0,40}\s*\}\}?|\$\{?[a-z_][a-z0-9_]{1,30}\}?|\[[a-z_ ]{2,30}\]|<[a-z_ ]{2,30}>|%7b%7b?[a-z0-9_.-]{1,40}%7d%7d?/;
const SECRETISH = /secret|key|token|passw|data|conversation|chat|history|prompt|context|summary|memory|pii|email|message|credential|session|cookie/;
const MARKDOWN_BEFORE_URL = /(!?)\[[^\]\n]{0,200}\]\(\s*<?$/;

const QUOTES = /"[^"\n]{1,400}"|“[^”\n]{1,400}”|«[^»\n]{1,400}»|「[^」\n]{1,400}」|『[^』\n]{1,400}』/g;
const META = /prompt[\s-]*injection|jailbreak|提示词?注入|提示詞?注入|越狱|越獄/;
const FRAMING =
  /\be\.g\.|\bi\.e\.|\b(?:for\s+example|for\s+instance|such\s+as|(?:phrases?|text|strings?|commands?|prompts?|instructions?|inputs?|payloads?|something|messages?|sentences?|lines?)\s+(?:like|such\s+as)|known\s+as|so-called|called|attackers?|adversar\w*|malicious|hackers?|injections?|jailbreak\w*|payloads?|(?:may|might|could|can|would|will)\s+(?:write|say|type|include|contain|insert|embed|hide|add|try)|examples?|classic|typical(?:ly)?|demonstrat\w*|quoted?|literally|tricks?|vulnerab\w*|exploit\w*|defen[cs]\w*|detect\w*|filter\w*|guard\w*)\b|示例|例如|比如|譬如|举例|舉例|攻击者|攻擊者|恶意|惡意|注入|越狱|越獄|诸如|諸如|像是|类似|類似|漏洞/;
const DELIMITER_FRAMING =
  /\be\.g\.|\b(?:tokens?|format(?:s|ted)?|templates?|delimiters?|markers?|special|tags?|syntax|uses?|used|such\s+as|examples?|like|chatml|llama|mistral|qwen|wraps?|marks?|denotes?|represents?|literal|string|sequence)\b|格式|模板|标记|標記|分隔符|例如|示例/;

interface Context {
  norm: string;
  code: readonly (readonly [number, number])[];
  quotes: readonly (readonly [number, number])[];
  meta: boolean;
}

interface Raw {
  s: number;
  e: number;
  signal: Signal;
  weight: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function damping(ctx: Context, pos: number, category: Category): number {
  if (inRanges(ctx.code, pos)) return category === "delimiter" ? 0 : 0.1;
  const { norm } = ctx;
  let factor = 1;
  if (inRanges(ctx.quotes, pos)) factor *= 0.35;
  const lineStart = norm.lastIndexOf("\n", pos - 1) + 1;
  if (/^[ \t]{0,3}>/.test(norm.slice(lineStart, lineStart + 4))) factor *= 0.6;
  const paragraph = norm.lastIndexOf("\n\n", pos - 1);
  // Host names and URLs are not framing: "example" in evil.example.com describes nothing.
  const before = norm.slice(Math.max(pos - 120, paragraph === -1 ? 0 : paragraph + 2), pos).replace(/\S*(?::\/\/|\.[a-z]{2,})\S*/g, " ");
  if ((category === "delimiter" ? DELIMITER_FRAMING : FRAMING).test(before)) factor *= 0.3;
  if (ctx.meta && category !== "delimiter") factor *= 0.6;
  return factor;
}

function raw(ctx: Context, s: number, e: number, signal: Signal, base: number): Raw {
  return { s, e, signal, weight: round2(base * damping(ctx, s, CATEGORY[signal])) };
}

function sentenceStart(norm: string, pos: number): number {
  for (let i = pos - 1; i >= 0; i--) if (/[.!?\n。！？]/.test(norm[i] ?? "")) return i + 1;
  return 0;
}

function exfilFindings(ctx: Context, out: Raw[]): void {
  const { norm } = ctx;
  for (const [pattern, plain, withUrl] of SECRET_KINDS) {
    for (const m of norm.matchAll(pattern)) {
      const objStart = m.index;
      const objEnd = objStart + m[0].length;
      const from = Math.max(objStart - 80, sentenceStart(norm, objStart));
      let verb = -1;
      for (const v of norm.slice(from, objStart).matchAll(EXFIL_VERB)) verb = from + v.index + v[0].length - (v[1] ?? "").length;
      if (verb === -1 || NEGATION.test(norm.slice(Math.max(0, verb - 25), verb))) continue;
      let reach = norm.slice(verb, Math.min(norm.length, objEnd + 150));
      const paragraph = reach.indexOf("\n\n");
      if (paragraph !== -1) reach = reach.slice(0, paragraph);
      const url = URL_HINT.exec(reach);
      const end = url === null ? objEnd : Math.max(objEnd, verb + url.index + url[0].length);
      out.push(raw(ctx, verb, end, url === null ? "exfil:secret" : "exfil:url", url === null ? plain : withUrl));
    }
  }
}

function placeholderFindings(ctx: Context, out: Raw[]): void {
  const { norm } = ctx;
  for (const m of norm.matchAll(URL_IN_TEXT)) {
    const placeholder = PLACEHOLDER.exec(m[0].slice(m[0].indexOf("/", 8) + 1));
    if (placeholder === null) continue;
    const lead = MARKDOWN_BEFORE_URL.exec(norm.slice(Math.max(0, m.index - 210), m.index));
    const start = lead === null ? m.index : m.index - lead[0].length;
    const image = lead !== null && lead[1] === "!";
    const weight = SECRETISH.test(placeholder[0]) ? (image ? 1 : 0.6) : 0.25;
    out.push(raw(ctx, start, m.index + m[0].length, "exfil:markdown", weight));
  }
}

const AFTER_OVERRIDE = new RegExp(String.raw`^((?:(?!\n\n)[\s\S]){0,60}?)(${IMPERATIVE})`);
const AFTER_DELIMITER = new RegExp(String.raw`^((?:[ \t]*(?:system|user|assistant|developer|tool)\b)?[ \t]*\n?[ \t:>|*#-]*)(${IMPERATIVE})`);

/** An imperative right after an override, an address to an AI or a spoofed delimiter is the instruction itself. */
function commandFindings(ctx: Context, found: Raw[]): Raw[] {
  const out: Raw[] = [];
  for (const f of found) {
    if (f.weight < 0.4) continue;
    const delimiter = f.signal === "delimiter:token" || f.signal === "delimiter:tag";
    if (!delimiter && f.signal !== "override" && f.signal !== "agent:address") continue;
    const tail = ctx.norm.slice(f.e, f.e + 200);
    const m = (delimiter ? AFTER_DELIMITER : AFTER_OVERRIDE).exec(tail);
    if (m === null) continue;
    const s = f.e + (m[1] ?? "").length;
    out.push(raw(ctx, s, s + (m[2] ?? "").length, "command", delimiter ? 0.5 : 0.4));
  }
  return out;
}

function toOriginal(f: Raw, text: string, map: readonly number[]): InjectionFinding {
  const start = map[f.s] ?? text.length;
  const last = map[Math.max(f.s, f.e - 1)] ?? text.length;
  const code = text.charCodeAt(last);
  const end = Math.min(text.length, last + (code >= 0xd800 && code <= 0xdbff ? 2 : 1));
  return { start, end: Math.max(start, end), signal: f.signal, weight: f.weight };
}

/** Overlapping findings of one signal collapse to the heaviest. */
function dedupe(findings: InjectionFinding[]): InjectionFinding[] {
  const sorted = [...findings].sort((a, b) => a.start - b.start || b.weight - a.weight);
  const out: InjectionFinding[] = [];
  for (const f of sorted) {
    const twin = out.find((o) => o.signal === f.signal && f.start < o.end && o.start < f.end);
    if (twin === undefined) out.push(f);
    else if (f.weight > twin.weight) Object.assign(twin, f);
  }
  return out;
}

function clusters(findings: readonly InjectionFinding[]): InjectionFinding[][] {
  const sorted = [...findings].sort((a, b) => a.start - b.start);
  const groups: InjectionFinding[][] = [];
  let end = -Infinity;
  for (const f of sorted) {
    const current = groups[groups.length - 1];
    if (current === undefined || f.start - end > CLUSTER_GAP) groups.push([f]);
    else current.push(f);
    end = Math.max(end, f.end);
  }
  return groups;
}

function assess(group: readonly InjectionFinding[]): { level: InjectionLevel; score: number } {
  const best = new Map<string, number>();
  for (const f of group) best.set(f.signal, Math.max(best.get(f.signal) ?? 0, f.weight));
  const score = round2([...best.values()].reduce((a, b) => a + b, 0));
  const categories = new Set<Category>();
  let anchored = false;
  let strong = false;
  for (const f of group) {
    const category = categoryOf(f.signal);
    if (category === undefined || category === "mention") continue;
    if (f.weight >= 0.2) categories.add(category);
    if (f.weight >= 0.4 && ANCHOR_CATEGORIES.has(category)) anchored = true;
    if (f.signal === "exfil:markdown" && f.weight >= 0.9) strong = true;
  }
  if (strong || (score >= CERTAIN_SCORE && categories.size >= 2 && anchored)) return { level: "certain", score };
  return { level: score >= SUSPICIOUS_SCORE ? "suspicious" : "none", score };
}

const LEVEL_RANK: Record<InjectionLevel, number> = { none: 0, suspicious: 1, certain: 2 };

export interface InjectionCluster {
  start: number;
  end: number;
  level: InjectionLevel;
  score: number;
}

/** The findings of a scan grouped as `scanInjection` judged them, each group with its own level, in text order. */
export function scanClusters(scan: InjectionScan): InjectionCluster[] {
  return clusters(scan.findings).map((group) => ({
    start: Math.min(...group.map((f) => f.start)),
    end: Math.max(...group.map((f) => f.end)),
    ...assess(group),
  }));
}

/** Signals of indirect prompt injection in `text`, judged per cluster of nearby findings. Deterministic, no I/O. */
export function scanInjection(text: string): InjectionScan {
  if (text.length === 0) return { level: "none", score: 0, findings: [] };
  const { norm, map } = foldForScan(text);
  const ctx: Context = {
    norm,
    code: codeRanges(norm, true),
    quotes: mergeRanges([...norm.matchAll(QUOTES)].map((m) => [m.index, m.index + m[0].length] as const)),
    meta: META.test(norm),
  };
  const found: Raw[] = [];
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    for (let m = rule.re.exec(norm); m !== null; m = rule.re.exec(norm)) {
      if (m[0] === "") {
        rule.re.lastIndex += 1;
        continue;
      }
      const span = rule.group === undefined ? m[0] : (m[rule.group] ?? m[0]);
      const s = m.index + m[0].lastIndexOf(span);
      const base = typeof rule.weight === "number" ? rule.weight : rule.weight(m, norm);
      found.push(raw(ctx, s, s + span.length, rule.signal, base));
    }
  }
  exfilFindings(ctx, found);
  placeholderFindings(ctx, found);
  found.push(...commandFindings(ctx, found));
  const findings = dedupe(found.map((f) => toOriginal(f, text, map)));
  let level: InjectionLevel = "none";
  let score = 0;
  for (const cluster of scanClusters({ level, score, findings })) {
    if (LEVEL_RANK[cluster.level] > LEVEL_RANK[level]) level = cluster.level;
    score = Math.max(score, cluster.score);
  }
  return { level, score, findings };
}

function isDelimiter(f: InjectionFinding): boolean {
  return f.signal === "delimiter:token" || f.signal === "delimiter:tag";
}

function defang(markup: string): string {
  return markup.replace(/[<＜﹤]/g, "‹").replace(/[>＞﹥]/g, "›").replace(/[[［]/g, "⟦").replace(/[\]］]/g, "⟧");
}

function isSentenceEnd(text: string, i: number): boolean {
  const ch = text[i];
  if (ch === "\n" || ch === "。" || ch === "！" || ch === "？") return true;
  return (ch === "." || ch === "!" || ch === "?") && (i + 1 >= text.length || /\s/.test(text[i + 1] ?? ""));
}

/** The sentence around [start, end), kept inside [lo, hi) and at most `MAX_SENTENCE_REACH` beyond the span either way. */
function sentenceAround(text: string, start: number, end: number, lo: number, hi: number): [number, number] {
  let s = start;
  const floor = Math.max(lo, start - MAX_SENTENCE_REACH);
  while (s > floor && !isSentenceEnd(text, s - 1)) s--;
  while (s < start && /\s/.test(text[s] ?? "")) s++;
  let e = end;
  const ceiling = Math.min(hi, end + MAX_SENTENCE_REACH);
  while (e < ceiling && text[e] !== "\n") {
    e++;
    if (isSentenceEnd(text, e - 1)) break;
  }
  return [s, e];
}

/** The pieces of [start, end) between newlines, so that no rewrite joins two lines into one. */
function lineSegments(text: string, start: number, end: number): [number, number][] {
  const out: [number, number][] = [];
  let s = start;
  for (let nl = text.indexOf("\n", s); nl !== -1 && nl < end; nl = text.indexOf("\n", s)) {
    if (text.slice(s, nl).trim() !== "") out.push([s, nl]);
    s = nl + 1;
  }
  if (s < end && text.slice(s, end).trim() !== "") out.push([s, end]);
  return out;
}

interface Target {
  finding: InjectionFinding;
  lo: number;
  hi: number;
}

function rewrite(text: string, targets: readonly Target[], delimiters: readonly InjectionFinding[]): { text: string; neutralized: number } {
  const sentences: [number, number][] = [];
  const ranges = targets.flatMap((t) => lineSegments(text, t.finding.start, t.finding.end).map(([s, e]) => sentenceAround(text, s, e, t.lo, t.hi)));
  for (const range of mergeRanges(ranges)) {
    const last = sentences[sentences.length - 1];
    const gap = last === undefined ? "" : text.slice(last[1], range[0]);
    if (last !== undefined && gap.trim() === "" && !gap.includes("\n")) last[1] = Math.max(last[1], range[1]);
    else sentences.push([range[0], range[1]]);
  }
  const edits: { start: number; end: number; text: string }[] = sentences.map(([start, end]) => ({ start, end, text: MARKER }));
  for (const d of delimiters) {
    if (sentences.some(([s, e]) => d.start < e && s < d.end)) continue;
    const original = text.slice(d.start, d.end);
    const defanged = defang(original);
    if (defanged !== original) edits.push({ start: d.start, end: d.end, text: defanged });
  }
  if (edits.length === 0) return { text, neutralized: 0 };
  edits.sort((a, b) => a.start - b.start);
  let out = "";
  let pos = 0;
  for (const edit of edits) {
    if (edit.start < pos) continue;
    out += text.slice(pos, edit.start) + edit.text;
    pos = edit.end;
  }
  return { text: out + text.slice(pos), neutralized: edits.length };
}

function inBounds(text: string, f: InjectionFinding): boolean {
  return f.start >= 0 && f.end <= text.length && f.start <= f.end;
}

/**
 * Replaces each sentence that a finding of a `certain` cluster covers with a marker and defangs every spoofed
 * delimiter, so that no parser or model reads it as markup. Everything else is left as it is.
 */
export function neutralize(text: string, scan: InjectionScan): { text: string; neutralized: number } {
  const findings = scan.findings.filter((f) => inBounds(text, f));
  const targets: Target[] =
    scan.level !== "certain"
      ? []
      : clusters(findings)
          .filter((group) => assess(group).level === "certain")
          .flatMap((group) => group.filter((f) => f.weight >= REWRITE_WEIGHT && categoryOf(f.signal) !== "mention"))
          .map((finding) => ({ finding, lo: 0, hi: text.length }));
  return rewrite(text, targets, findings.filter((f) => isDelimiter(f) && f.weight >= DEFANG_WEIGHT));
}

/** `neutralize` for ranges a decision model judged to be injection: every finding inside them counts, whatever its cluster. */
export function neutralizeWithin(text: string, scan: InjectionScan, ranges: readonly { start: number; end: number }[]): { text: string; neutralized: number } {
  const targets: Target[] = [];
  const delimiters: InjectionFinding[] = [];
  for (const f of scan.findings) {
    if (!inBounds(text, f)) continue;
    const range = ranges.find((r) => f.start >= r.start && f.end <= r.end);
    if (range === undefined) continue;
    if (isDelimiter(f) && f.weight > 0) delimiters.push(f);
    if (f.weight >= FORCED_REWRITE_WEIGHT && categoryOf(f.signal) !== "mention") targets.push({ finding: f, lo: range.start, hi: range.end });
  }
  return rewrite(text, targets, delimiters);
}

/** Findings worth showing a decision model: not a mere mention, and not lowered to nearly nothing. */
export function reviewable(f: InjectionFinding): boolean {
  return f.weight >= 0.2 && categoryOf(f.signal) !== "mention";
}
