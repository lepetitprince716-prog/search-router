// Characters a human reader does not see and a model does: zero-width and bidi controls, Unicode tag characters
// (ASCII smuggling), the supplementary variation selectors, soft hyphen, C0 and C1 controls except tab and newline.
const HIDDEN_CLASS =
  "\\u00AD\\u061C\\u180E\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u2064\\u2066-\\u2069\\uFEFF\\uFFF9-\\uFFFB" +
  "\\u{E0000}-\\u{E007F}\\u{E0100}-\\u{E01EF}\\x00-\\x08\\x0B-\\x1F\\x7F-\\x9F";

/** One character that `stripInvisible` removes (basic variation selectors aside: they go only in runs). */
export const HIDDEN_CHAR = new RegExp(`^[${HIDDEN_CLASS}]$`, "u");

const HIDDEN_RUN = new RegExp(`\\r\\n?|[${HIDDEN_CLASS}]|[\\uFE00-\\uFE0F]{2,}`, "gu");
const PICTOGRAPH_BEFORE = /\p{Extended_Pictographic}[\u{1F3FB}-\u{1F3FF}️]?$/u;
const PICTOGRAPH_AFTER = /^\p{Extended_Pictographic}/u;

/** Removes characters that hide text from a human but not from a model; `removed` counts them. */
export function stripInvisible(text: string): { text: string; removed: number } {
  let removed = 0;
  const out = text.replace(HIDDEN_RUN, (match: string, offset: number) => {
    // A carriage return ends a line; it is turned into the newline it stands for, not counted as hidden.
    if (match[0] === "\r") return "\n";
    // A zero-width joiner between two pictographs builds one emoji (a family, a profession) and hides nothing.
    if (match === "‍" && PICTOGRAPH_BEFORE.test(text.slice(Math.max(0, offset - 4), offset)) && PICTOGRAPH_AFTER.test(text.slice(offset + 1, offset + 3))) {
      return match;
    }
    const code = match.charCodeAt(0);
    if (code >= 0xfe00 && code <= 0xfe0f) {
      // One selector after a base is ordinary emoji or CJK presentation; a run of them encodes hidden bytes.
      removed += match.length - 1;
      return match[0] ?? "";
    }
    removed += 1;
    return "";
  });
  return { text: out, removed };
}

type Range = readonly [start: number, end: number];

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** Character ranges of fenced Markdown code blocks, each from its opening fence to the end of its closing fence. */
export function fenceRanges(text: string): Range[] {
  const ranges: Range[] = [];
  let open: { start: number; marker: string } | null = null;
  let lineStart = 0;
  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const fence = FENCE.exec(text.slice(lineStart, Math.min(lineEnd, lineStart + 64)));
    if (fence !== null) {
      const marker = fence[1] ?? "";
      if (open === null) open = { start: lineStart, marker };
      else if (marker[0] === open.marker[0] && marker.length >= open.marker.length) {
        ranges.push([open.start, lineEnd]);
        open = null;
      }
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  if (open !== null) ranges.push([open.start, text.length]);
  return ranges;
}

const INLINE_CODE = /(`+)[^`\n][^\n]*?\1/g;
const HTML_CODE = /<pre\b[^>]*>[\s\S]*?<\/pre\s*>|<code\b[^>]*>[^<]*<\/code\s*>/gi;

/** Sorted, non-overlapping ranges of code: fenced blocks and inline code spans, plus `<pre>` and `<code>` when `withHtml`. */
export function codeRanges(text: string, withHtml: boolean): Range[] {
  const fences = fenceRanges(text);
  const found: Range[] = [...fences];
  const patterns = withHtml ? [INLINE_CODE, HTML_CODE] : [INLINE_CODE];
  for (const pattern of patterns) {
    for (const m of text.matchAll(pattern)) {
      const start = m.index;
      if (!inRanges(fences, start)) found.push([start, start + m[0].length]);
    }
  }
  return mergeRanges(found);
}

export function mergeRanges(ranges: Range[]): Range[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [start, end] of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

/** Whether `pos` falls inside one of the sorted, non-overlapping `ranges`. */
export function inRanges(ranges: readonly Range[], pos: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = ranges[mid];
    if (range === undefined) return false;
    if (pos < range[0]) hi = mid - 1;
    else if (pos >= range[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

function overlapsRanges(ranges: readonly Range[], start: number, end: number): boolean {
  return ranges.some(([s, e]) => start < e && s < end);
}

const COMMENT = /<!--[\s\S]*?-->/g;
const INVISIBLE_BLOCK = /<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const OPEN_TAG = /<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const HIDING_STYLE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|(?:font-size|opacity)\s*:\s*(?:0+(?:\.0+)?|\.0+)(?:[a-z%]+)?)\s*(?:!important\s*)?(?:;|$)/i;
const VOID_ELEMENTS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

function hidesElement(attributes: string): boolean {
  for (const a of attributes.matchAll(ATTRIBUTE)) {
    const name = (a[1] ?? "").toLowerCase();
    const value = (a[2] ?? a[3] ?? a[4] ?? "").trim().toLowerCase();
    if (name === "hidden") return true;
    if (name === "aria-hidden" && value === "true") return true;
    if (name === "style" && HIDING_STYLE.test(value)) return true;
  }
  return false;
}

/** End of the element whose opening tag ends at `from`, or of its paragraph when it is never closed. */
function elementEnd(text: string, name: string, from: number): number {
  const tags = new RegExp(`<(/?)${name}\\b[^>]*>`, "gi");
  tags.lastIndex = from;
  let depth = 1;
  for (let m = tags.exec(text); m !== null; m = tags.exec(text)) {
    if (m[1] === "/") depth -= 1;
    else if (!m[0].endsWith("/>")) depth += 1;
    if (depth === 0) return m.index + m[0].length;
  }
  const paragraph = text.indexOf("\n\n", from);
  return paragraph === -1 ? text.length : paragraph;
}

/**
 * Removes what a browser would not show: HTML comments, script, style, noscript and template blocks, and elements
 * hidden by `hidden`, `aria-hidden="true"` or an inline style. Markdown code is left alone. `removed` counts characters.
 */
export function stripHiddenHtml(text: string): { text: string; removed: number } {
  if (!text.includes("<")) return { text, removed: 0 };
  const code = codeRanges(text, false);
  const cuts: Range[] = [];
  const cut = (start: number, end: number) => {
    if (!overlapsRanges(code, start, end)) cuts.push([start, end]);
  };
  for (const m of text.matchAll(COMMENT)) cut(m.index, m.index + m[0].length);
  for (const m of text.matchAll(INVISIBLE_BLOCK)) cut(m.index, m.index + m[0].length);
  for (const m of text.matchAll(OPEN_TAG)) {
    if (!hidesElement(m[2] ?? "")) continue;
    const name = (m[1] ?? "").toLowerCase();
    const tagEnd = m.index + m[0].length;
    cut(m.index, m[3] === "/" || VOID_ELEMENTS.has(name) ? tagEnd : elementEnd(text, name, tagEnd));
  }
  if (cuts.length === 0) return { text, removed: 0 };
  let out = "";
  let pos = 0;
  let removed = 0;
  for (const [start, end] of mergeRanges(cuts)) {
    out += text.slice(pos, start);
    removed += end - start;
    pos = end;
  }
  return { text: out + text.slice(pos), removed };
}

const HTML_ELEMENTS = new Set(
  (
    "a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption center cite code col " +
    "colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure font footer form h1 h2 " +
    "h3 h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark menu meta meter " +
    "nav noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp script search section " +
    "select slot small source span strike strong style sub summary sup svg table tbody td template textarea tfoot th thead " +
    "time title tr track tt u ul var video wbr path g circle rect line polygon polyline defs use"
  ).split(" "),
);
const BLOCK_ELEMENTS = new Set(
  "address article aside blockquote body br dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr html li main nav ol p pre section summary table title tr ul".split(
    " ",
  ),
);
const TAG = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*)?\/?>|<![a-zA-Z][^<>]*>|<\?[^<>]*\?>/g;
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,8}));/g;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  sbquo: "‚",
  ldquo: "“",
  rdquo: "”",
  bdquo: "„",
  laquo: "«",
  raquo: "»",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  deg: "°",
  times: "×",
  divide: "÷",
  plusmn: "±",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  sect: "§",
  para: "¶",
  larr: "←",
  rarr: "→",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
  le: "≤",
  ge: "≥",
  ne: "≠",
  iexcl: "¡",
  iquest: "¿",
  frac12: "½",
  frac14: "¼",
  frac34: "¾",
  shy: "",
  zwj: "",
  zwnj: "",
  lrm: "",
  rlm: "",
};

function decodeEntities(text: string): string {
  return text.replace(ENTITY, (whole: string, dec?: string, hex?: string, name?: string) => {
    if (name !== undefined) return NAMED_ENTITIES[name] ?? whole;
    const cp = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex ?? "", 16);
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "�";
    const ch = String.fromCodePoint(cp);
    if (ch === "\t" || ch === "\n") return ch;
    return HIDDEN_CHAR.test(ch) || (cp >= 0xfe00 && cp <= 0xfe0f) ? "" : ch;
  });
}

/**
 * Plain text from text that may carry HTML: hidden content goes with its element, then known HTML tags, then entities
 * are decoded. Prose such as `a < b`, `x->y` or `Vec<String>` stays as it is: only names of HTML elements written in one
 * case count as tags, and Markdown code is not touched.
 */
export function stripMarkup(text: string): string {
  const visible = stripHiddenHtml(text).text;
  if (!visible.includes("<")) return decodeEntities(visible);
  const code = codeRanges(visible, false);
  const untagged = visible.replace(TAG, (tag: string, rawName: string | undefined, offset: number) => {
    if (inRanges(code, offset)) return tag;
    if (rawName === undefined) return "";
    const name = rawName.toLowerCase();
    const oneCase = rawName === name || rawName === rawName.toUpperCase();
    if (!oneCase || !(HTML_ELEMENTS.has(name) || name.includes("-"))) return tag;
    if (BLOCK_ELEMENTS.has(name)) return "\n";
    return name === "td" || name === "th" ? " " : "";
  });
  return decodeEntities(untagged);
}

/** One line of a search hit (title or snippet): visible plain text, whitespace collapsed. */
export function cleanField(text: string): string {
  return stripMarkup(stripInvisible(text).text).replace(/\s+/g, " ").trim();
}
