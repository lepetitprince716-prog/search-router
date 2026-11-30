/** Every secret name the router knows. The one place that lists them. */
export const KEY_NAMES = [
  "TAVILY_API_KEY",
  "EXA_API_KEY",
  "PARALLEL_API_KEY",
  "TINYFISH_API_KEY",
  "DEEPSEEK_API_KEY",
  "GEMINI_API_KEY",
  "JEV_API_KEY",
  "OPENROUTER_API_KEY",
  "GITHUB_TOKEN",
  "STACKEXCHANGE_KEY",
  "CONTEXT7_API_KEY",
  "OPENALEX_API_KEY",
  "SEMANTIC_SCHOLAR_API_KEY",
  "JINA_API_KEY",
  "QIANFAN_API_KEY",
  "BOCHA_API_KEY",
] as const;

export type KeyName = (typeof KEY_NAMES)[number];

/** Other names a key is also read from, after its own: in the environment, then in the file. */
export const KEY_ALIASES: Readonly<Partial<Record<KeyName, readonly string[]>>> = {
  JEV_API_KEY: ["TYPESAFE_API_KEY"],
};

/** Every variable a key value can come from: the known names and their aliases. */
export const KEY_SOURCE_NAMES: readonly string[] = [...KEY_NAMES, ...Object.values(KEY_ALIASES).flatMap((names) => names ?? [])];

export function isKeyName(text: string): text is KeyName {
  return (KEY_NAMES as readonly string[]).includes(text);
}

export type KeySource = "env" | "file" | "unset";

/** What may be said about a key: never the value. */
export interface KeyStatus {
  name: KeyName;
  source: KeySource;
  length: number;
}

const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;

/** Parses a value to be stored. The error never repeats the value. */
export function keyValue(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const value = raw.trim();
  if (value === "") return { ok: false, error: "the value is empty" };
  if (WHITESPACE_OR_CONTROL.test(value)) return { ok: false, error: "the value contains whitespace, a line break or a control character" };
  return { ok: true, value };
}
