// Cues that narrow a specialist within a broad kind (SPEC "Classification"): a specialist claims a query only when it
// fits, because the first backend with hits wins and a specialist that answers a query it is weak for ends the search early.
import { EXACT_PATTERNS } from "./classify.ts";

const PROJECT_CUE =
  /\b(?:github|gitlab|repo(?:s|sitory|sitories)?|librar(?:y|ies)|crates?|packages?|modules?|sdks?|frameworks?|open[- ]source|source code|implementation of|(?:tool|cli|plugin|extension)s? (?:for|to))\b|开源|源码|库|框架/i;

/** The query asks for a project to use: a repository, library, package, SDK, framework or tool. */
export function projectCue(query: string): boolean {
  return PROJECT_CUE.test(query);
}

const GO_CUE = /\bgolang\b|\bgo (?:modules?|packages?|librar(?:y|ies)|lib|sdk|client)\b|\b(?:in|for|with) go\b|\bgo\.mod\b|\bpkg\.go\.dev\b/i;

/** The query is about the Go language. "go" alone is too common an English word to count. */
export function goCue(query: string): boolean {
  return GO_CUE.test(query);
}

const TECH_WORDS = new Set([
  ...["api", "apis", "sdk", "cli", "library", "framework", "package", "module", "plugin", "config", "configuration", "configure"],
  ...["install", "installation", "setup", "function", "method", "class", "interface", "type", "types", "hook", "hooks", "component"],
  ...["endpoint", "middleware", "router", "schema", "query", "migration", "deploy", "deployment", "compile", "build", "runtime"],
  ...["javascript", "typescript", "node", "nodejs", "deno", "bun", "react", "vue", "svelte", "angular", "nextjs", "next.js", "vite", "webpack"],
  ...["tailwind", "css", "html", "dom", "python", "django", "flask", "fastapi", "pandas", "numpy", "pytorch", "tensorflow", "jax"],
  ...["rust", "cargo", "tokio", "golang", "java", "kotlin", "spring", "swift", "swiftui", "c++", "cpp", "csharp", ".net", "dotnet"],
  ...["ruby", "rails", "php", "laravel", "elixir", "haskell", "scala", "sql", "sqlite", "postgres", "postgresql", "mysql", "redis"],
  ...["mongodb", "docker", "kubernetes", "k8s", "helm", "terraform", "nginx", "linux", "bash", "zsh", "git", "npm", "pip", "yarn", "pnpm"],
  ...["aws", "gcp", "azure", "lambda", "graphql", "grpc", "websocket", "oauth", "jwt", "regex", "json", "yaml", "toml", "wasm"],
  ...["llm", "langchain", "openai", "anthropic", "huggingface", "transformers", "vscode", "neovim", "vim", "emacs"],
]);

/** An identifier-like token, or a programming technology or term: what a documentation index can answer. */
export function technicalCue(query: string): boolean {
  if (EXACT_PATTERNS.some((pattern) => pattern.test(query))) return true;
  const words = query.toLowerCase().match(/[a-z0-9][a-z0-9+#.]*[a-z0-9+#]|[a-z0-9]/g) ?? [];
  return words.some((word) => TECH_WORDS.has(word) || TECH_WORDS.has(word.replace(/\.$/, "")));
}
