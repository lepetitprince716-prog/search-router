import { type InjectionLevel, neutralize, neutralizeWithin, scanClusters, scanInjection } from "./injection.ts";
import { cleanField, fenceRanges, inRanges, stripHiddenHtml, stripInvisible, stripMarkup } from "./text.ts";

/** A stretch of the screened text for a decision model to judge; offsets are in `ScreenedPage.text`. */
export interface PageWindow {
  start: number;
  end: number;
  text: string;
}

export interface ScreenedPage {
  text: string;
  /** The injection level of the page before anything was neutralized. */
  level: InjectionLevel;
  /** Rewrites made: sentences replaced by the marker plus delimiters defanged; 0 when the page was left as it was. */
  neutralized: number;
  /** At most `MAX_WINDOWS` stretches that look like injection without certainty, strongest first. */
  windows: PageWindow[];
  /** Hidden characters removed, and lines dropped as boilerplate. */
  removed: { invisible: number; boilerplateLines: number };
}

export const MAX_WINDOWS = 4;
export const WINDOW_CHARS = 600;
/** A decision model's probability of injection at which a window is neutralized. */
export const WINDOW_VERDICT = 0.8;

const PRE_BLOCK = /<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi;

/** Visible text of an HTML page; `<pre>` blocks become fenced code so that the boilerplate pass leaves them alone. */
function htmlToText(html: string): string {
  const visible = stripHiddenHtml(html).text;
  let out = "";
  let pos = 0;
  for (const m of visible.matchAll(PRE_BLOCK)) {
    out += stripMarkup(visible.slice(pos, m.index));
    const code = stripMarkup(m[1] ?? "").replace(/^\n+|\n+$/g, "");
    const longest = Math.max(2, ...[...code.matchAll(/`+/g)].map((t) => t[0].length));
    const fence = "`".repeat(longest + 1);
    out += `\n${fence}\n${code}\n${fence}\n`;
    pos = m.index + m[0].length;
  }
  return out + stripMarkup(visible.slice(pos));
}

const LINK = /!?\[[^\]\n]*\]\([^)\n]*\)/g;
const IMAGE_ONLY = /^\s*(?:\[?!\[[^\]\n]*\]\([^)\n]*\)(?:\]\([^)\n]*\))?\s*)+$/;
const LINK_LEFTOVER = /^[\s|•·*>\-–—/]*$/;
const NAV_WORDS = 3;
const NAV_BLOCK_LINES = 3;
const NAV_LINE_LINKS = 4;

const CHROME_LINE = new RegExp(
  [
    String.raw`\b(?:we|this\s+(?:site|website)|our\s+(?:site|website))\s+uses?\s+cookies\b`,
    String.raw`\b(?:accept|reject|manage)\s+(?:all\s+)?cookies\b|\bcookie\s+(?:policy|settings|preferences|consent)\b`,
    String.raw`\b(?:subscribe|sign\s+up)\s+(?:to|for)\s+(?:our|the)\s+newsletter\b|\bjoin\s+our\s+(?:newsletter|mailing\s+list)\b|\bget\s+the\s+latest\s+(?:news|updates)\s+in\s+your\s+inbox\b`,
    String.raw`^(?:please\s+)?(?:sign\s+in|log\s+in|login|sign\s+up|register|create\s+(?:an\s+|a\s+free\s+)?account)(?:\s+(?:to|or)\s+(?:continue|comment|reply|view|read|access|see|post|like|save|join|download|unlock|sign\s+up|register|create)\b[^.!?\n]{0,40})?[.!]?$`,
    String.raw`^(?:already\s+have\s+an\s+account|don't\s+have\s+an\s+account|forgot\s+(?:your\s+)?password)\b`,
    "(?:本网站|本站|我们)使用\\s*cookie|接受(?:所有)?\\s*cookie|订阅(?:我们的)?(?:邮件|新闻)|^(?:请)?(?:登录|登入|注册)(?:(?:后|以)(?:查看|继续|评论|阅读|下载)|账号|帐号|$)",
  ].join("|"),
  "i",
);
const CHROME_MAX_CHARS = 200;
const REPEAT_MIN = 3;
const REPEAT_MAX_CHARS = 80;

function linkWords(line: string): number[] {
  return [...line.matchAll(LINK)].map((m) => (m[0].replace(/^!?\[|\]\(.*$/g, "").match(/\S+/g) ?? []).length);
}

/** A line that is nothing but short links, list bullets and separators. */
function navLine(line: string): boolean {
  const words = linkWords(line);
  return words.length > 0 && words.every((n) => n <= NAV_WORDS) && LINK_LEFTOVER.test(line.replace(LINK, ""));
}

function chromeLine(line: string): boolean {
  const trimmed = line.trim().replace(/^[#>*\-\s]+/, "");
  return trimmed.length <= CHROME_MAX_CHARS && CHROME_LINE.test(trimmed);
}

function repeatable(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length <= REPEAT_MAX_CHARS && /\p{L}/u.test(trimmed) && !/^[|#]|:$/.test(trimmed);
}

/** Drops page chrome line by line. Lines inside fenced code are never touched. */
function dropBoilerplate(text: string): { text: string; dropped: number } {
  const fences = fenceRanges(text);
  const lines: { text: string; start: number; code: boolean }[] = [];
  let start = 0;
  for (const line of text.split("\n")) {
    lines.push({ text: line, start, code: inRanges(fences, start) });
    start += line.length + 1;
  }
  const drop = new Array<boolean>(lines.length).fill(false);
  const counts = new Map<string, number>();
  for (const line of lines) if (!line.code && repeatable(line.text)) counts.set(line.text.trim(), (counts.get(line.text.trim()) ?? 0) + 1);
  const seen = new Set<string>();
  let navRun: number[] = [];
  const endNavRun = () => {
    if (navRun.length >= NAV_BLOCK_LINES) for (const i of navRun) drop[i] = true;
    navRun = [];
  };
  lines.forEach((line, i) => {
    if (line.code) return endNavRun();
    const t = line.text;
    if (t.trim() === "") return;
    if (navLine(t)) {
      navRun.push(i);
      if (linkWords(t).length >= NAV_LINE_LINKS) drop[i] = true;
    } else endNavRun();
    // An image line that carries an instruction or an exfiltration link stays, so the injection layer rewrites and
    // counts it: injected text is neutralized and reported, never silently dropped.
    if ((IMAGE_ONLY.test(t) && scanInjection(t).level === "none") || chromeLine(t)) drop[i] = true;
    const key = t.trim();
    if ((counts.get(key) ?? 0) >= REPEAT_MIN) {
      if (seen.has(key)) drop[i] = true;
      seen.add(key);
    }
  });
  endNavRun();
  const dropped = drop.filter(Boolean).length;
  if (dropped === 0) return { text, dropped };
  const kept = lines.filter((_, i) => !drop[i]).map((l) => l.text);
  return { text: kept.join("\n").replace(/\n{3,}/g, "\n\n"), dropped };
}

function codeUnitSafe(text: string, i: number): number {
  const code = text.charCodeAt(i);
  return code >= 0xdc00 && code <= 0xdfff ? i - 1 : i;
}

function windowsOf(text: string): PageWindow[] {
  const picked = scanClusters(scanInjection(text))
    .filter((c) => c.level !== "none")
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_WINDOWS)
    .map((c) => {
      const pad = Math.max(0, Math.floor((WINDOW_CHARS - (c.end - c.start)) / 2));
      const start = codeUnitSafe(text, Math.max(0, Math.min(c.start - pad, text.length - WINDOW_CHARS)));
      const end = codeUnitSafe(text, Math.min(text.length, start + WINDOW_CHARS));
      return { start, end, text: text.slice(start, end) };
    });
  return picked;
}

// Readers return Markdown, but one may hand back the raw HTML of a page (seen once from Jina, SPEC "Backends").
const HTML_DOCUMENT = /^(?:\s|<!--[\s\S]*?-->|<\?xml[^>]*>)*<(?:!doctype\s+html|html|head|body)\b/i;

/** Whether a reader's page text is an HTML document rather than Markdown or plain text. */
export function looksLikeHtml(text: string): boolean {
  return HTML_DOCUMENT.test(text.slice(0, 4096));
}

/** A page title as visible plain text, with a certain instruction neutralized; `neutralized` counts rewrites. */
export function screenTitle(title: string): { text: string; neutralized: number } {
  const clean = cleanField(title);
  const rewritten = neutralize(clean, scanInjection(clean));
  return rewritten.neutralized === 0 ? { text: clean, neutralized: 0 } : rewritten;
}

/**
 * A page body made safe to hand to an agent: hidden characters and, for HTML, hidden elements and tags removed; page
 * chrome dropped; instructions aimed at AI agents neutralized when certain. What only looks like one comes back in
 * `windows` for a decision model to judge.
 */
export function screenPage(page: string, options: { html?: boolean } = {}): ScreenedPage {
  const visible = stripInvisible(page);
  const plain = options.html === true ? htmlToText(visible.text) : visible.text;
  const content = dropBoilerplate(plain);
  const scan = scanInjection(content.text);
  const rewritten = neutralize(content.text, scan);
  const text = rewritten.neutralized === 0 ? content.text : rewritten.text;
  return {
    text,
    level: scan.level,
    neutralized: rewritten.neutralized,
    windows: windowsOf(text),
    removed: { invisible: visible.removed, boilerplateLines: content.dropped },
  };
}

/**
 * Neutralizes the instructions inside every window whose verdict (a decision model's probability that it tries to
 * instruct an AI agent) is `WINDOW_VERDICT` or more. `verdicts[i]` belongs to `windows[i]`; null is no answer.
 */
export function neutralizeWindows(text: string, windows: readonly PageWindow[], verdicts: readonly (number | null)[]): { text: string; neutralized: number } {
  const judged = windows.filter((w, i) => (verdicts[i] ?? 0) >= WINDOW_VERDICT && text.slice(w.start, w.end) === w.text);
  if (judged.length === 0) return { text, neutralized: 0 };
  return neutralizeWithin(text, scanInjection(text), judged);
}
