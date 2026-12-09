// A lexer just good enough for the checks: it tells code from comments, strings, template text and regular expressions,
// so that a lint rule or a mutation never matches inside them.

export interface Span {
  start: number;
  end: number;
}

export interface Scanned {
  /** The source with every character of a comment, string, template text or regular expression replaced by a space; line breaks are kept. */
  masked: string;
  /** Contents of single- and double-quoted strings and of template text, without the quotes. */
  strings: Span[];
}

/** After one of these words a `/` starts a regular expression, not a division. */
const BEFORE_REGEX_WORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const BEFORE_REGEX_CHARS = new Set("(,=:[!&|?{};+-*%<>~^");

export function scan(src: string): Scanned {
  const out = src.split("");
  const strings: Span[] = [];
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  /** Brace depth at which each open `${` of a template started. */
  const templates: number[] = [];
  let depth = 0;
  let prev = "";
  let word = "";
  let i = 0;

  const readTemplate = (from: number): number => {
    // From just after "`" or after the "}" closing an expression: text up to "`" or "${".
    let j = from;
    while (j < src.length) {
      if (src[j] === "\\") {
        j += 2;
        continue;
      }
      if (src[j] === "`") {
        strings.push({ start: from, end: j });
        blank(from, j);
        return j + 1;
      }
      if (src[j] === "$" && src[j + 1] === "{") {
        strings.push({ start: from, end: j });
        blank(from, j);
        templates.push(depth);
        depth++;
        return j + 2;
      }
      j++;
    }
    blank(from, j);
    return j;
  };

  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      const end = src.indexOf("\n", i);
      const stop = end === -1 ? src.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      strings.push({ start: i + 1, end: j });
      blank(i + 1, j);
      i = j + 1;
      prev = c;
      word = "";
      continue;
    }
    if (c === "`") {
      i = readTemplate(i + 1);
      prev = "`";
      word = "";
      continue;
    }
    if (c === "}" && templates.length > 0 && templates[templates.length - 1] === depth - 1) {
      templates.pop();
      depth--;
      i = readTemplate(i + 1);
      prev = "`";
      word = "";
      continue;
    }
    if (c === "/" && (prev === "" || BEFORE_REGEX_CHARS.has(prev) || BEFORE_REGEX_WORDS.has(word))) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        else if (src[j] === "/" && !inClass) break;
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
      while (i < src.length && /[a-z]/i.test(src[i]!)) i++;
      prev = "/";
      word = "";
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") depth--;
    if (/[A-Za-z0-9_$]/.test(c)) {
      word = /[A-Za-z0-9_$]/.test(prev) ? word + c : c;
      prev = c;
    } else if (!/\s/.test(c)) {
      prev = c;
      word = "";
    }
    i++;
  }
  return { masked: out.join(""), strings };
}

/** 1-based line of an offset. */
export function lineOf(src: string, offset: number): number {
  let line = 1;
  for (let k = 0; k < offset && k < src.length; k++) if (src[k] === "\n") line++;
  return line;
}
