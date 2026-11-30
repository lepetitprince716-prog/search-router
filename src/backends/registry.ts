import type { KeyStore } from "../keys/store.ts";
import type { Backend } from "../outcome.ts";
import { createArxiv } from "./arxiv.ts";
import { createBaidu } from "./baidu.ts";
import { createBocha } from "./bocha.ts";
import { createContext7 } from "./context7.ts";
import { createDeepseek } from "./deepseek.ts";
import { createExa } from "./exa.ts";
import { createGithub, createGithubIssues } from "./github.ts";
import { createHn } from "./hn.ts";
import { createOpenAlex } from "./openalex.ts";
import { createParallel } from "./parallel.ts";
import { createPkgGo } from "./pkg-go.ts";
import { createSemanticScholar } from "./semantic-scholar.ts";
import { createStackExchange } from "./stackexchange.ts";
import { createTavily } from "./tavily.ts";
import { createTavilyKeyless } from "./tavily-keyless.ts";
import { createTinyfish } from "./tinyfish.ts";
import { createYou } from "./you.ts";

/** Every known backend, in registry order (the last tie-breaker in `plan`). */
export function allBackends(keys: KeyStore): Backend[] {
  return [
    createYou(),
    createParallel(() => keys.get("PARALLEL_API_KEY")),
    // The keyless endpoint is the same index with a small per-IP cap: with a key it only costs a wasted call.
    { ...createTavilyKeyless(), enabled: () => (keys.get("TAVILY_API_KEY") ?? "") === "" },
    createTavily(() => keys.get("TAVILY_API_KEY")),
    createExa(() => keys.get("EXA_API_KEY")),
    createTinyfish(() => keys.get("TINYFISH_API_KEY")),
    createDeepseek(() => keys.get("DEEPSEEK_API_KEY")),
    createHn(),
    createOpenAlex(() => keys.get("OPENALEX_API_KEY")),
    createArxiv(),
    createSemanticScholar(() => keys.get("SEMANTIC_SCHOLAR_API_KEY")),
    createStackExchange(() => keys.get("STACKEXCHANGE_KEY")),
    createGithub(() => keys.get("GITHUB_TOKEN")),
    createGithubIssues(() => keys.get("GITHUB_TOKEN")),
    createContext7(() => keys.get("CONTEXT7_API_KEY")),
    createPkgGo(),
    createBaidu(() => keys.get("QIANFAN_API_KEY")),
    createBocha(() => keys.get("BOCHA_API_KEY")),
  ];
}
