// Search quality of the general backends: a dated snapshot of one benchmark, used to break ties in speed (SPEC "Plan").
// Source: Artificial Analysis Search Index, leaderboard data to 2026-11-09, https://artificialanalysis.ai/agents/search-api
// (index out of 100, no confidence intervals: gaps of 1 to 3 points are probably noise). Entries used:
//   Exa lite 79, You.com highlights 74 (snippets 68), Parallel fast 73, TinyFish 71, DeepSeek 69, Tavily basic 66.
// `tavily-keyless` is the same index as `tavily`. A specialist has no score and writes `null` in its own file.
// To update: read the leaderboard again, change the numbers and the date above, and nothing else.
export const QUALITY = {
  exa: 79,
  you: 74,
  parallel: 73,
  tinyfish: 71,
  deepseek: 69,
  tavily: 66,
  "tavily-keyless": 66,
} as const;
