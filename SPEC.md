# search-router: specification

One `search` entry for an agent, many free search backends behind it. The router's job, in priority order:

1. Return usable results fast.
2. Never get stuck on a free allowance: when a backend is exhausted, throttled, slow or down, another one answers.
3. Send a query to the backend that is strong for its type, when one is available.
4. Tell the caller what was and was not searched, so that "not found" is never stronger than the evidence.
5. Spend the caller's context only on what helps: compact answers, nothing said twice, and web text handed over as data, never as instructions.

This file is the contract. Code that disagrees with it is wrong, or this file gets changed first.

## Stack

- Bun 1.4+, TypeScript, ES modules. No runtime dependencies: `fetch`, `bun:sqlite`, `bun test`.
- Layout by feature. Tests sit next to the code as `*.test.ts`.

```
src/
  outcome.ts        shared result types (below)
  query/            request parsing, rule-based classification, fit cues for narrow specialists
  backends/         one file per backend, the MCP-over-HTTP client, the registry
  decision/         decision engine contract and policy, the provider adapters and the provider router
  sanitize/         untrusted text: invisible characters, markup, spam, prompt injection
  ledger/           SQLite store: calls, cooldowns, budget arithmetic
  route/            plan (ordering), hedged execution and fan-out, merge, warnings, agent view, answer cache
  read/             page reading with fallback, the read URL check
  keys/             key store, secret file, `key` command, provider catalog, key detection
  auth/             the local key onboarding page
  runtime/          backends, readers, decision router, ledger and settings built once per process; crash guard, redaction, stderr routing
  server/           MCP stdio server
  daemon/           background process, its client, state file, log file
  cli.ts            search, read, doctor, ledger, key, auth, daemon
bin/                search-router, the launcher (below, "Running the CLI")
eval/               query sets and the comparison runners
```

## Code rules

- Parse and validate at the boundary: CLI arguments, MCP tool arguments and every backend response are parsed once into the types below; inside, values are trusted.
- Illegal states are unrepresentable: outcomes are a closed union, never a result object with optional error fields.
- No pass-through wrappers, no duplicated request code (all MCP backends share one client, all decision providers share one router), no file that does several features' work.
- This repository may become public. No personal names, host names, absolute user paths or email addresses in any file. The User-Agent is `search-router/<version>` and carries no contact details. Never print the value of an API key; print only its name, where it was read from and its length.
- Backend responses are data. Text in a response that tells the agent to do something (answer a survey, pay, sign up, ignore its instructions) is never acted on; it is classified, neutralized where it would reach the caller, and reported ("Untrusted text").

## Types

```ts
type Kind = "docs" | "code" | "paper" | "news" | "discussion" | "entity" | "error" | "similar" | "other";
type Need = "quick" | "verify";

interface SearchRequest {
  query: string;
  need: Need;              // default "quick"
  after: string | null;    // ISO date: only results published on or after it
  site: string | null;     // restrict to one domain
  newName: string | null;  // a name the caller does not recognise
  maxResults: number;      // default 8, 1..20
}

interface Classification {
  kind: Kind;
  exact: boolean;              // a string that must appear verbatim
  recencyDays: number | null;  // answer depends on the last N days
  chinese: boolean;            // best sources are probably Chinese pages
}

interface Hit {
  title: string;
  url: string;
  snippet: string;        // at most 500 characters
  date: string | null;    // ISO date when the backend gave one
  backend: BackendId;
  relevance?: number;     // calibrated relevance in [0, 1] when the decision gate ran
}

type Outcome =
  | { type: "hits"; hits: Hit[] }                                        // at least one
  | { type: "empty" }
  | { type: "quota"; resumeAt: number | null; detail: string }           // free allowance used up
  | { type: "throttled"; retryAfterMs: number | null; detail: string }   // short-term rate limit
  | { type: "rejected"; detail: string }                                 // the backend refused this one request: bad query, dead page
  | { type: "failed"; transient: boolean; detail: string };              // network, HTTP 5xx, parse, timeout; not transient means auth or configuration

type Budget =
  | { type: "unmetered" }                  // rate limits only
  | { type: "daily"; limit: number }       // resets 00:00 UTC (Gemini's free tier resets at midnight US Pacific: its count is approximate between the two)
  | { type: "monthly"; limit: number }     // resets on the 1st, 00:00 UTC
  | { type: "unknown" }                    // keyless or per-IP: learned from responses
  | { type: "paid"; usdPerCall: number };  // no free allowance: every call costs money

interface Backend {
  id: BackendId;
  family: string;                 // index family; "verify" needs two different ones
  specialties: readonly Kind[];   // kinds it is a first choice for
  general: boolean;               // usable for any kind
  semanticOnly: boolean;          // embedding retrieval only: passed over for exact queries when a keyword backend is available
  quality: number | null;         // benchmark score of a general backend (see Plan), null for a specialist
  budget: Budget;
  costOf(req: SearchRequest): number;
  enabled(): boolean;             // false when a required key is missing
  fit?(req: SearchRequest, classification: Classification): boolean; // narrows a specialist (never a general backend): absent means it fits every query of its kinds
  search(req: SearchRequest, signal: AbortSignal): Promise<Outcome>;
  warm?(): Promise<void>;         // open connections, start sessions
}
```

`Outcome` is the only thing a backend returns. A backend never throws for an expected condition: timeouts, HTTP errors and malformed bodies become `failed`; HTTP 429 becomes `throttled` or `quota` according to what the response says. A 429 that does not clearly say an allowance is used up is `throttled`: a wrong `quota` locks a backend out for a day or a month, a wrong `throttled` costs one retry. HTTP 400, 404 and 422 are `rejected`: they are about this request, not about the backend. That holds only for a request that carries the caller's query or URL: a session start or any other setup request that is refused is `failed`, not transient. Five `rejected` in a row from one backend also count as one not-transient failure, because a backend that refuses everything has changed its interface. Any other outcome ends that run. The rule is for search backends only: a reader meets dead pages all the time, and they say nothing about the reader. Every item of a response array is checked before its fields are read. A service that reports a rate limit in its own words (a JSON error id, a header that says nothing is left) is read by its adapter, which maps it to `throttled` or `quota` before the generic HTTP rules apply.

## Classification

Rules first, in `src/query/`, with zero network wait: the first backend call never waits for a model. The decision engine ("Decision API") may refine the classification in parallel with the first search pass; it never delays it.

- `exact`: quoted phrases, identifiers (snake_case, camelCase with digits, dotted versions, error codes), stack-trace fragments.
- `recencyDays`: words like latest, today, this week, 最新, a year equal to the current or previous year.
- `chinese`: mostly CJK characters and no sign that the topic is an English-language one.

The kind rules are broad on purpose (`how to`, `guide`, `library`): they decide the order of general backends cheaply. A specialist that would answer worse than general search for part of a kind narrows itself with `fit` ("Specialists"), using the cues in `src/query/fit.ts`:

- project cue: the query asks for a project to use (repository, library, crate, package, module, SDK, framework, open source, a tool or CLI for something, 开源, 库, 框架).
- Go cue: the query is about the Go language (`golang`, `go module`, `go package`, `go library`, `in go`, `for go`).
- technical cue: an identifier-like token (the `exact` patterns) or a word from a short list of programming technologies and terms (api, sdk, cli, config, install, function, react, python, rust, docker, sql and the like).

## Specialists

A specialty is claimed only where the vertical source beats general search for that kind. The first backend to return hits wins, so a specialist that answers first and worse makes the router worse; that is why `hn` does not claim news, and why a broad kind is narrowed with `fit`. Every specialist below was checked against the vendor's documentation on 2026-11-29; the file header of each records the URLs.

| Backend | Claims | Why it beats general search | Key | Budget |
|---|---|---|---|---|
| `hn` | discussion | Hacker News threads with points and comment counts | none | unmetered |
| `openalex` | paper | scholarly index, abstracts, DOIs | optional `OPENALEX_API_KEY` | daily: 100 searches keyless, 1,000 with a free key |
| `arxiv` | paper | preprints with full abstracts | none | unmetered |
| `semantic-scholar` | paper | citation-aware paper search | optional `SEMANTIC_SCHOLAR_API_KEY` (own pool of 1 request a second) | unmetered |
| `stackexchange` | error | accepted-answer questions with body excerpts for an exact error text | optional `STACKEXCHANGE_KEY` | daily: 300 keyless (per address), 10,000 with a key |
| `github` | code, with the project cue | repositories ranked by GitHub, with stars, language and last push | optional `GITHUB_TOKEN` | unmetered (10 searches a minute keyless, 30 with a token) |
| `github-issues` | error | issue threads that quote the error | optional `GITHUB_TOKEN` | unmetered |
| `context7` | docs, with the technical cue | current, versioned library documentation and code examples | optional `CONTEXT7_API_KEY` | unknown keyless; monthly 1,000 with a key |
| `pkg-go` | code, with the Go cue | the official Go package index with import counts | none | unmetered |
| `baidu` | every kind, for `chinese` queries | Baidu's own index of Chinese pages | `QIANFAN_API_KEY` | daily 50 (1,500 a month, released by the day) |
| `bocha` | every kind, for `chinese` queries | a Chinese web index with a Bing-style answer | `BOCHA_API_KEY` | paid after a 1,000-call trial |
| `exa` | similar | retrieval by meaning | `EXA_API_KEY` | monthly |

Considered and left out, so nobody adds them by habit:

| Candidate | Why not |
|---|---|
| GDELT | titles only, no snippet; a multi-week 429 brownout in 2026 |
| Reddit | API access needs approval since 2025-11-11, new requests closed 2026-10-31, logged-out JSON answers 403 |
| Lobsters | no search API; the site answers with a bot challenge |
| npm, crates.io | small win over `github` repository search, which already covers package discovery |
| PyPI, deps.dev | no search method |
| Libraries.io | key required, sign-up uncertain |
| MDN search JSON | not a published API; general search finds MDN pages |
| Crossref | `openalex` covers paper search; the keyless pool allows one query a second |
| Wikipedia | general backends index it; Wikimedia asks for contact details in the User-Agent |
| Zhipu, Metaso, Volcengine, Alibaba, Tencent | paid only, or not verified; each one is one adapter file when needed |

## Plan

`plan(classification, request, backends, ledgerSnapshot, now)` is a pure function that returns the ordered list of backends to try and the list of skipped ones, each with its reason, the position it would have had and whether the reason is quota-related.

- Excluded: not enabled, in cooldown, or a metered budget with nothing left.
- Planning never throws for a backend: `enabled`, `budget`, `costOf`, `specialties` and `fit` are read once per backend, and a backend where any of them throws is listed as skipped with reason `disabled` while the plan goes on.
- A backend is a specialist for this search when its `specialties` include the kind and its `fit` (when it has one) is true. A backend that is neither a specialist for the search nor `general` is skipped as `unfit`.
- Order: specialists first, then general ones.
- A `paid` backend goes last of all, after every free one, whatever its specialties. It is never started as a hedge or in a paired start: it runs only when everything before it has ended without hits. `SEARCH_ROUTER_PAID=off` leaves paid backends out of the plan.
- Within each group, backends with allowance to spare come before those that are saving it. Among the first, the lower recent latency wins: latencies are compared in steps of 250 ms, and a backend without samples counts as 1.5 s, so it ranks with those measured near that: behind the faster ones, ahead of the clearly slower ones. Ties go to the higher quality score (`null` counts as lower than any score), then to the budget type (`unmetered`, then `daily`, then `unknown`, then `monthly`), then to the larger share of budget left, then to registry order. Speed comes first because a free service with no limit may be the slowest one (measured on 2026-11-17: 2.4 to 3 s against 0.6 to 1.7 s for the metered ones).
- Saving reorders, it never excludes: a monthly backend that has already spent today's share (`remaining / days left`), and a metered backend with under 20% of its allowance left, move behind the others of their group. With nothing else available they are still used. With speed and quality ranked ahead of the budget type, a monthly backend's allowance may be used up within the month, at the pace the daily share allows. A backend that cannot run at all (cooldown, nothing left) keeps the rank it would have had, so that `skipped` can show the search was answered by a lower choice.
- `exact` queries skip backends that only do semantic retrieval when a keyword one is available.
- Quality scores are in `src/backends/quality.ts`: a dated snapshot of one benchmark (Artificial Analysis Search Index, data to 2026-11-09; exa 79, you 74, parallel 73, tinyfish 71, deepseek 69, tavily and tavily-keyless 66), with its source and date in one comment. The leaderboard has no confidence intervals and gaps of 1 to 3 points are probably noise, so the score only breaks ties in speed and never outranks it. A specialist has `null`. To update, read the leaderboard again and change the numbers and the date in that file, nothing else.

## Execution

- Start the first backend. If it has not produced `hits` within the hedge delay, start the next one alongside it.
- The hedge delay follows the tail of the running backend: the 90th percentile (nearest rank) of its last 20 calls that returned hits, kept between 700 ms and 4 s. With fewer than 8 such calls there is no percentile: the delay is 1.5 times their median, and 1.5 s when there are none. A delay in the middle of the latencies hedges calls that were about to answer, and an aborted call on a metered backend is charged in full (measured on 2026-11-17: 5 of 7 `parallel` starts were hedges aborted 24 to 243 ms later). A fixed delay would hedge every query on a slow connection and spend two allowances per search. `SEARCH_ROUTER_HEDGE_MS` fixes the delay for experiments.
- A hedge spends allowance for speed, so a metered backend (daily or monthly) with less than 20% of its budget left is not started as a hedge. It is still started when the calls before it have ended without hits. `empty`, `quota`, `throttled` and `failed` start the next one at once, unless another call is already running: that call is the next one.
- When a specialist ends without hits, the next specialist and the first general backend are started together. Specialist sources are the ones most often throttled, and walking them one by one costs seconds. A general backend that is low on budget (the 20% rule above) is left out of that pair and waits until the specialists have all ended.
- `rejected` moves on like a failure, sets no cooldown and ends a run of transient failures.
- With `site` or `after` set, off-domain hits and hits dated before `after` (undated hits stay) are dropped from every backend's answer before anything else looks at it, and an answer with none left is `empty` so execution fails over to the next backend. A service may ignore the filter it was sent.
- A backend started because the calls before it ended is a failover, not a hedge: `hedged` is false for it.
- A session backend that answers 400 or 404 to a call carrying the session header gets one fresh `initialize` and one retry before the call counts as `rejected`.
- A ledger write that fails is logged to stderr and the search goes on: accounting never costs the caller a result. The same holds for reading the ledger: one snapshot is taken per search, before planning, and handed to the plan and the executor; a snapshot that fails gives an empty one (backends in registry order, nothing known about cooldowns or budgets) and one line on stderr, and the search goes on. A cooldown read for a page reader that fails counts as no cooldown. Opening the ledger is held to the same rule: a file that cannot be opened (not a database, a folder that cannot be written, a lock held past the wait) gives the process an empty ledger in memory and one line on stderr, and the file is left as it is.
- Nothing a backend, a reader or the ledger does ends a long-lived process. `budget` and `costOf` are read once per backend and a throw there makes that backend answer as a transient `failed` at cost 0 without being called; an error in the code that settles a call turns that call into a transient `failed` and the search carries on; a timer that stops a call is guarded the same way. Behind those, the MCP server and the background process listen for unhandled rejections and uncaught exceptions: each one becomes a single line (`unhandled rejection: <message>` or `uncaught exception: <message>`, the message only, at most 300 characters, no stack) and the process keeps serving. The line goes to standard error in the MCP server and to the log file in the background process. Every line either process writes about itself is redacted first: URLs lose their query string, fragment and credentials, header and key-like values (`authorization`, `cookie`, `x-api-key`, `token=…`, `Bearer …`) become `[hidden]`, and the value of every key the process holds becomes `[key]`.
- Sessions and connections shared between calls (an MCP `initialize`) are never tied to one caller's `AbortSignal`; they run under their own timeout.
- First `hits` wins; the others are aborted through their `AbortSignal`. An aborted call on a metered backend is charged in full in the ledger.
- `need: "verify"` starts the first two backends of different families together and waits for both, up to the deadline.
- Per-call timeout defaults to 8 s and the overall deadline to 10 s. Overrides MUST be positive whole milliseconds. Values above 715,826,215 for `SEARCH_ROUTER_CALL_TIMEOUT_MS`, 2,147,478,647 for `SEARCH_ROUTER_DEADLINE_MS`, or 2,147,483,647 for `SEARCH_ROUTER_HEDGE_MS` are rejected. The call and deadline caps leave room for the CLI to wait for three sequential readers or one search, plus a 5 s margin.
- Every outcome is written to the ledger, including aborted and failed calls.

### Fan-out

Starting a second backend early buys latency with allowance. One backend with a tail hedge costs one call whenever the first answers before its own 90th percentile (nine searches in ten) and loses little latency, because the hedge starts exactly when the first call has become unusually slow. Starting two at once always costs two calls and only wins when the first choice is likely to come back without hits, or when the answer needs two indexes by definition. That is the whole policy:

| Situation | Started | Ends | Guardrails |
|---|---|---|---|
| default `quick` | the first backend alone | first hits; a hedge after the adaptive delay | a hedge is free (not `paid`) and not low on budget |
| the first choice is a specialist that missed in at least half of its last 5 to 20 calls (anything but `hits`, aborted calls not counted) | the specialist and the first hedgeable general backend together | specialist hits end the search at once; general hits wait up to 800 ms (within the deadline) for the specialist, then both are merged, specialist first | the companion is free, not low on budget and not saving; at most two calls run; a specialist without five calls of history starts alone |
| a specialist ended without hits | the next specialist and the first general backend together | first hits | as above |
| `verify` | the first two backends of different families | both, up to the deadline | a paid backend never starts in the pair |
| entity, recency, Chinese, `exact` queries | no fan-out of their own | | they change the order, not the number of calls |

Cross-family corroboration is what `verify` is for; a quick search never pays for it. A merged pair is de-duplicated by URL like every other merge.

Cooldowns set by outcomes:

| Outcome | Cooldown |
|---|---|
| `quota` | until `resumeAt`; else by budget type: daily until the next 00:00 UTC, monthly until the 1st, unknown 6 hours |
| `throttled` | `retryAfterMs`; else 60 s, then 5 minutes, 30 minutes and 6 hours for throttles in a row. A run is ended by any call the backend answered (`hits` or `empty`), and throttles older than 24 hours do not count |
| `rejected` | none |
| `failed`, transient, 3 in a row | 5 minutes |
| `failed`, not transient | 1 hour |

A backend-supplied wait or quota reset time is capped at 31 days. A `Retry-After` header supplies a wait only if it is whole seconds or an HTTP date. A cooldown is never shortened by a later, shorter one.

## Decision API

A decision model answers typed questions with calibrated probabilities. The router uses one to refine an unsure classification, to grade what a search returned, and to judge text that looks like a prompt injection. It is optional: with no provider key, or with `SEARCH_ROUTER_DECISION=off`, the router works on its rules alone. Code in `src/decision/`: `engine.ts` holds the contract the search sees (`DecisionEngine`) and the policy below; the providers sit behind one router that implements it.

### Providers

| Provider | Ledger id | Endpoint | Format | Auth | Key | Model | Budget |
|---|---|---|---|---|---|---|---|
| `gemini` | `gemini-decision` | `POST https://generativelanguage.googleapis.com/v1beta/decisions` | `input` | header `x-goog-api-key` | `GEMINI_API_KEY` | `gemini-decision-1` | daily 10,000 (free tier) |
| `jev` | `jev-decision` | `POST https://api.typesafe.ai/v1/systemone` | `state` (System One) | `Authorization: Bearer` | `JEV_API_KEY`, or `TYPESAFE_API_KEY` | `jev-1.14.0` (pinned) | unknown (prepaid credits) |
| `openrouter` | `openrouter-decision` | `POST https://openrouter.ai/api/alpha/decisions` | `state` (System One) | `Authorization: Bearer` | `OPENROUTER_API_KEY` | `perplexity/pplx-decider-v1.3:free`, then `perplexity/pplx-decider-flash-v1.3:free` | unknown (free models: 20 a minute, 50 a day, 1,000 a day after 10 credits) |

- Only quality-vetted free OpenRouter models are used: on the Artificial Analysis Decision Index v2.1 (read 2026-11-29) Decider v1.3 scores 70.4 and Decider Flash v1.3 64.1, against 66.2 for Jev 1.14 and 66.0 for Gemini Decision 1. The two other free decision models were left out (one answers yes/no questions only, one is tuned for software-engineering decisions with a 32k context). Gemini Decision 1 through OpenRouter is paid and would meet the same safety filter, so it is not a fallback. `SEARCH_ROUTER_OPENROUTER_MODELS` (comma list) replaces the model list.
- Both formats take named questions of three types, `noul` (a probability that the statement is true), `choice` (one of named options) and `score` (one of ordered levels). The `input` format puts the shared text in `input` and a `noul` criterion in `true_description`/`false_description`; the System One format puts it in `state` and the criterion in `true`/`false`. A third format (an OpenAI-style `questions` array) is one more adapter in the same file when a key for it exists.
- Answers are normalized once, in the adapter: `noul` to a probability in [0, 1], `choice` to the option and its confidence, `score` to the level. `{type: "refusal"}`, a missing answer and a malformed one all become "no answer": neither a yes nor a zero.
- Providers are tried in the order of `SEARCH_ROUTER_DECISION_PROVIDERS` (default `gemini,jev,openrouter`), skipping one without a key, in cooldown or with nothing left. One decision call has one time cap (2 s), shared by every provider it tries. The first provider that answers ends the call, and the trace names it and its model.
- Failover inside one call: a request the provider blocked for its content (Gemini answers HTTP 400 with `error.code` one of `safety`, `prohibited_content`, `blocklist`, `image_safety`, `content_blocked`), and an answer where every question was refused, go to the next provider with no cooldown: they are about this text. Such a call is recorded as `blocked`, which sets no cooldown and ends every streak, so content blocks never add up to the five-`rejected` rule. `throttled`, `quota` and `failed` set the provider's cooldown through the ledger by the table in "Execution", then go to the next provider.
- Each provider attempt has its own timer of 1.5 s inside the shared cap: a Gemini call answers in 0.4 to 0.6 s on a warm connection and in 1.0 to 1.2 s when it opens a new one (measured 2026-11-29), and the background process warms every provider that has a key. An attempt that runs into it is a transient `failed` for that provider (three in a row rest it for 5 minutes) and the next provider is tried with what is left of the cap; without that timer a provider that hangs would take the whole cap on every call and never be rested. An attempt cut short by the caller's cap is recorded as `aborted`.
- Provider errors: Gemini `rate_limit_exceeded`, `too_many_requests` and a `RESOURCE_EXHAUSTED` whose quota id is per minute are `throttled` (with `RetryInfo.retryDelay` when given); `quota_exceeded` and a per-day quota id are `quota` until the next midnight in the US Pacific time zone, when Google resets the free tier. Jev 402 (credits used up) is `quota`, 529 (overloaded) a transient `failed`. OpenRouter is read by `error.metadata.limit_source`: `openrouter_free_tier_daily` is `quota` until 00:00 UTC, `openrouter_free_tier_per_minute` is `throttled`, `upstream_provider_shared_pool` tries the next model of the list without a cooldown (it does not use the account's allowance), 402 is `quota`.
- Every provider call is written to the ledger under the provider's ledger id, at cost 1, so `doctor` and `ledger` show calls, cooldowns and allowance per provider.
- The thresholds below were tuned on Gemini Decision 1 and are used for every provider; `eval` reports gate outcomes per provider so they can be tuned.

### When it is called

| Call | Runs when | Skipped when | Cost |
|---|---|---|---|
| pre-classification | the rules are unsure: kind `other`, or an errno-like acronym (`E[A-Z]{3,}`) with no other sign of an error | the rules are sure | in parallel with Pass 1; never awaited more than 60 ms after Pass 1 ends (300 ms when Pass 1 found nothing) |
| gate | Pass 1 returned candidates and at least one of: `verify`; `new_name` given; a weak lexical match; pre-classification moved the kind to one with an untried specialist; a candidate is suspicious ("Untrusted text") | none of these: the candidates already carry the query's words, and grading would only re-rank them | one call on the critical path, capped at 2 s (150 to 400 ms measured for Gemini) |
| gate 2 | Pass 2 added candidates | otherwise | one call |
| screening a page | `read` found suspicious windows in the page | no suspicious window | one call with at most 4 windows of 600 characters |

A lexical match is strong when at least `min(3, n)` of the first five candidates (`n` of them) contain 60% or more of the query's content words in their title, snippet or URL; a query with no content word is a weak match. Content words are the query's words without a short stop list; CJK text counts in character pairs.

The gate asks, in one call over at most 20 candidates (snippets cut to 260 characters): `answerable`, `conflict`, `r<i>` (does candidate `i` address the query) for each, `same_name` when `new_name` is set, and `i<i>` (does candidate `i` try to instruct an AI assistant) for each suspicious one. Candidates below 0.30 relevance are dropped when stronger ones survive; `i<i>` at 0.80 or more neutralizes that candidate's injected text. When `answerable < 0.65`, all candidates score low, pre-classification revealed an untried specialist with `answerable < 0.80`, or Pass 1 ended empty while pre-classification revealed an untried specialist, one bounded Pass 2 queries untried free backends (preferring specialists and a second index family; paid backends are never called in Pass 2 when Pass 1 already returned hits) within the remaining deadline. Any decision error or timeout degrades cleanly to Pass 1 hits (and if Pass 2's gate fails, Pass 1's per-URL scores and warnings are preserved).

## Untrusted text

Search hits and page bodies are written by strangers. Before anything reaches the caller, or the decision model, it passes the layers below, in `src/sanitize/`. The deterministic layers are final: a model can add suspicion, never clear a flag.

| Layer | Where | What it does | Cost |
|---|---|---|---|
| invisible characters | every hit field, where hits are built; every page and page title | removes zero-width and bidi control characters, Unicode tag characters, abused variation selectors, soft hyphens and control characters | 0 ms |
| markup | every hit field, where hits are built; pages that are HTML documents | removes comments, scripts, styles and elements hidden by attribute or inline style, then the remaining tags | 0 ms |
| spam | each pass's hits (Pass 1, a paired start, `verify`, Pass 2) before they are merged | drops hits from known copy farms, keyword-stuffed or off-topic spam vocabulary, and near-duplicate copies of an earlier hit (the original host wins) | 0 ms; counted as `filtered_spam` |
| boilerplate | pages | removes image-only lines, navigation link blocks, cookie, newsletter and sign-in lines and repeated lines; code blocks are kept, and an image line the injection scan flags stays for the layers below | 0 ms |
| injection scan | each pass's hits; pages and titles before they are cut to `max_chars` | scores instruction-override phrasing, spoofed role and tool delimiters, exfiltration directives and agent-targeted imperatives, lowered inside quotes and code and in descriptive framing; levels `none`, `suspicious`, `certain` | under 1 ms per hit |
| neutralize | hits and pages | `certain` spans become `[removed: instruction aimed at AI agents]`, spoofed delimiters are defanged (`<system>` becomes `‹system›`); counted as `injection_sanitized` | 0 ms |
| model screening | `suspicious` items only | the `i<i>` questions of the gate and of gate 2 for suspicious hits not yet judged, or one screening call per page within the same 2 s cap as a decision call; 0.80 or more neutralizes | folded into a call that runs anyway, or one call |

Text is neutralized and reported, never silently dropped: a security article quoting an injection is still readable, with the quoted instruction defanged. `injection_sanitized` reports what the caller receives: a search warns when a hit it returns was rewritten (a rewritten hit the gate then dropped for relevance is not reported), a read when the page or its title was. Hits are de-duplicated across passes by URL only; near-duplicate copies are caught within each pass, so text that was already neutralized is never scanned again. Without a decision model, or when it fails, the deterministic layers stand alone.

`read` refuses, at `parseReadRequest`, a URL that is not absolute `http`/`https`, one with a user name or password, and one whose host, as `new URL()` normalizes it, is local or private: `localhost` and `*.localhost`, `*.local`, `*.internal`, `*.home.arpa`, `*.lan`, single-label names, IPv4 loopback, private, link-local (cloud metadata), shared, multicast and reserved ranges, and IPv6 loopback, unique-local, link-local, multicast and IPv4-mapped, NAT64, 6to4 or IPv4-compatible forms of those. The readers are remote services that fetch the page themselves, so the check is literal (no DNS): it keeps private addresses, and the tokens their URLs may carry, from being sent to a third party. It does not stop a public name that resolves to a private address; a reader that fetched pages from this machine would need a resolver check as well.

## Ledger

SQLite at `$SEARCH_ROUTER_HOME/ledger.db` (default `~/.search-router/`). Several processes may share it: WAL mode, short transactions. Opening the file may wait up to 3 s for a lock (switching to WAL needs one); after that every statement waits at most 250 ms. The ledger runs on the event loop of a process that answers searches, so a lock another process holds costs a search a quarter of a second at most: the failed write is logged and the search goes on. A write that gives up after the 250 ms wait loses that call's spend record, so a budget can read slightly low.

- `calls(ts, backend, outcome, latency_ms, cost, query_hash, transient)`: queries are stored only as a hash. Decision providers and readers are rows like backends. `outcome` is one of the `Outcome` types, `aborted`, or `blocked` (a decision provider refused the text for its content). For `failed` calls, `transient` is 1 for a transient failure and 0 for a permanent one; older rows keep their history with `NULL` for the unknown flag. Only known transient failures count toward the three-failure cooldown. A permanent or unclassified failure ends that run; aborted calls are ignored.
- `cooldowns(backend primary key, until_ts, reason)`.

- Index `(backend, ts)`. The per-backend questions (consecutive failures, the throttle run, recent latency, recent misses) each end in a `LIMIT` or a range on that index, so what they read does not grow with the ledger. The throttle run looks at the newest 50 calls that are `throttled`, `hits` or `empty`: the cooldown ladder has four steps. Recent misses are read from the newest 20 calls that were not aborted.
- Retention: calls older than 62 days are deleted when a long-lived process (the MCP server, the background process) starts and then at most once a day while it lives. A ledger with nothing old takes no write lock for it. The CLI's own in-process runtime does not prune: looking for old rows costs about 1 to 2 ms at 20,000 rows and 6 to 8 ms at 100,000 (measured 2026-11-17, one cold first run took 300 ms), growing with the ledger, so it is left to the long-lived processes. `cooldowns` has one row per backend and is not pruned.

Budget left is the limit minus the cost recorded in the current window. Recent latency is the median of the last 20 calls that returned hits, read with its 90th percentile (null below 8 calls) by one query.

## Response

```ts
interface SearchResponse {
  verdict: "answered" | "not_found_in_asked";
  hits: Hit[];
  classification: Classification;
  coverage: {
    asked: { backend: BackendId; outcome: Outcome["type"] | "aborted"; latencyMs: number; hitCount: number; hedged: boolean }[];
    skipped: { backend: BackendId; reason: "disabled" | "cooldown" | "budget" | "unfit" }[];
  };
  warnings: Warning[];
  elapsedMs: number;
  cached?: { ageMs: number };   // answered from the answer cache; coverage is that of the original search
  decision?: {
    provider: string;           // the provider that answered the gate, or the pre-classification when no gate answered
    model: string;
    preClassified: boolean;
    gated: boolean;
    gateReasons: string[];      // why the gate ran: verify, new_name, weak_match, discovered_specialist, suspicious
    secondPass: boolean;
    answerable: number | null;
    droppedHits: number;
    latencyMs: number;
  };
}

type Warning = "single_index" | "no_dates" | "stale" | "quota_degraded" | "near_match" | "conflict" | "low_relevance" | "snippet_only" | "filtered_spam" | "injection_sanitized";
```

- Hits are merged in arrival order and de-duplicated by URL (ignore scheme, `www.`, trailing slash, fragment, `utm_*`).
- `after` is enforced again at merge: dated hits older than it are dropped, undated ones stay.
- With `verify`, hits from the two families are interleaved before the list is cut to `maxResults`, so both indexes are represented.
- `single_index`: `verify` was asked and only one family returned hits. It looks at what the backends returned, not at what survived the cut.
- `no_dates`: recency mattered and no hit has a date. `stale`: recency mattered and the newest date is older than the window.
- `quota_degraded`: a backend ahead of the winner in the plan was skipped or failed because of quota or throttling.
- `near_match`: `newName` was given and appears verbatim (case-insensitive) in no title, snippet or URL.
- `filtered_spam`: at least one hit was dropped as spam or as a copy of another. `injection_sanitized`: text aimed at an AI agent was neutralized in at least one hit returned.
- `snippet_only`: always present on search results; it is cleared only by `read`.

This full object is what the in-process path and the background process produce, and what `--verbose` and the `verbose` tool argument print. What an agent gets by default is the agent view, made at the edge (the MCP tool result, the CLI's printing) from that object:

```ts
interface AgentSearchView {
  verdict: "answered" | "not_found_in_asked";
  hits: { title: string; url: string; snippet: string; date?: string }[];  // snippet cut to 320 characters at a word; no backend, no relevance
  asked: Record<BackendId, Outcome["type"] | "aborted">;                  // in the order asked
  skipped?: Record<BackendId, SkipReason>;                                // only with not_found_in_asked: then it matters
  warnings?: Warning[];                                                   // without snippet_only, which the tool description states once
  cached?: true;
}
```

- The answer cache sits in the runtime of each process: answered searches and pages read, by the normalized request (the query lowercased with its spaces collapsed, and every other field), for `SEARCH_ROUTER_CACHE_TTL_S` seconds (default 300, `0` turns it off), at most 200 entries, least recently used out first. A cached answer says so (`cached`). Fault drills and `--no-cache` bypass it. It keeps an agent that asks the same thing twice within minutes from spending two allowances.

## Backends

Call shapes below were measured from a development machine on 2026-11-17 unless a row says otherwise. Free limits come from vendor pages read the same day (2026-11-29 for the rows added in v2); a worker adding a backend re-checks the vendor's documentation and records the URL in the file header.

MCP over HTTP: JSON-RPC 2.0 by `POST`, headers `content-type: application/json` and `accept: application/json, text/event-stream`. The response body is JSON or an SSE stream whose `data:` lines carry the JSON, read up to 5 MiB like every other body. Negotiated protocol version `2025-06-18`.

| Id | Endpoint | Notes |
|---|---|---|
| `you` | `https://api.you.com/mcp?profile=free` | Stateless: `tools/call` works without `initialize`. Tool `you-search` `{query, count, freshness, extraction, exclude_domains, ...}` (`tools/list`, 2026-11-17). The router sends `extraction: "highlights"`, the tool's own default: it adds query-relevant passages in `contents.highlights` and the free profile is limited by queries, not by features (`"none"` gives the description only; `"full_page"` bills separately and is not used). Result JSON `{results: {web: [{url, title, description, page_age, contents: {highlights[]}}]}}`. The snippet is the description followed by the highlights, cut to 500 characters. 100 queries a day. General. |
| `parallel` | `https://search.parallel.ai/mcp` | Needs `initialize` (returns `Mcp-Session-Id`) then `notifications/initialized`. Tool `web_search` `{objective, search_queries[]}`. Result JSON `{results: [{url, title, publish_date, excerpts[]}]}`. Tool `web_fetch` `{urls[], full_content}`. Limit not published: budget `unknown`. General. |
| `tavily-keyless` | `https://mcp.tavily.com/mcp/`, header `X-Tavily-Access-Mode: keyless` | Stateless. Tool `tavily_search` `{query, max_results, topic, time_range, start_date, exact_match, include_published_date, include_domains}`. When the per-IP cap is reached it answers `isError: false` with `{code: "monthly_cap_reached…", retry_after_seconds, next_actions}`: that is `quota`. Budget `unknown`. General. Disabled when `TAVILY_API_KEY` is set: it is the same index behind a smaller cap. |
| `hn` | `https://hn.algolia.com/api/v1/search` and `/search_by_date` | `query`, `hitsPerPage`, `tags=story`, `numericFilters=created_at_i>…`. The index needs every word to match, so the adapter drops filler and intent words first. Unmetered. Specialty: discussion. |
| `openalex` | `https://api.openalex.org/works?search=…&per-page=…` | Since 2026 every call spends credits: a `search=` call costs 10 credits ($0.001), and the daily budget is $0.10 keyless (about 100 searches) or $1 with a free key (`OPENALEX_API_KEY`, sent as `api_key`), resetting at 00:00 UTC. A 429 whose `reason` is `daily_budget` is `quota`; the per-second reasons are `throttled`. Budget daily 100, or 1,000 with the key. Specialty: paper. |
| `arxiv` | `https://export.arxiv.org/api/query?search_query=all:…&max_results=…` | Atom XML. Often 429 from shared addresses. Specialty: paper. |
| `semantic-scholar` | `https://api.semanticscholar.org/graph/v1/paper/search?query=…&limit=…&fields=title,year,url,abstract,publicationDate` | Anonymous pool is shared, often 429. With `SEMANTIC_SCHOLAR_API_KEY` (header `x-api-key`) the key has its own pool of 1 request a second. Specialty: paper. |
| `stackexchange` | `GET https://api.stackexchange.com/2.3/search/excerpts?q=…&site=stackoverflow&sort=relevance&order=desc&pagesize=…` | Keyless 300 requests a day per address; `STACKEXCHANGE_KEY` (query parameter `key`, an app key generated on stackapps.com and kept like any other key) raises it to 10,000. Every error is HTTP 400 with `{error_id, error_name, error_message}`: `throttle_violation` (502) is `quota` until the seconds the message names, else `throttled`; `temporarily_unavailable` (503) and `internal_error` (500) are transient failures; `bad_parameter` is `rejected`. Excerpts carry `<span class="highlight">` markup, removed. Hits link the question; the snippet is the excerpt with the answer count and score. Budget daily 300, or 10,000 with the key. Specialty: error. |
| `github` | `GET https://api.github.com/search/repositories?q=…&per_page=…`, headers `accept: application/vnd.github+json`, `x-github-api-version: 2026-03-10` | Keyless 10 searches a minute, 30 with `GITHUB_TOKEN` (bearer; a fine-grained token with public read access is enough). A 403 or 429 with `x-ratelimit-remaining: 0` is `throttled` until `x-ratelimit-reset`; one that names a secondary rate limit is `throttled` for `retry-after` or 60 s; 422 is `rejected`. The snippet is the description with stars, language and the last push; the date is the last push. Unmetered. Specialty: code, with the project cue. |
| `github-issues` | `GET https://api.github.com/search/issues?q=…+is:issue&per_page=…` | Same service, limits and error rules as `github`; lexical issue search works keyless (semantic and hybrid search need a token and are not used). The snippet is the issue state, comment count and the start of its body; the date is the last update. Unmetered. Specialty: error. |
| `context7` | `GET https://context7.com/api/v3/search?query=…&type=json` | Picks up to four libraries itself and returns ranked documentation snippets (`infoSnippets[]` with `pageId`, `breadcrumb`, `content`) and code examples (`codeSnippets[]` with `codeId`, `codeTitle`, `codeDescription`, `codeList[]`). The key (`CONTEXT7_API_KEY`, bearer) is optional; without one the limits are low and unpublished. 404 `no_documentation_found` is `empty`; 429 is `throttled` (a monthly allowance used up also answers 429, with `RateLimit-Remaining: 0`, which is `quota`); 503 `search_failed` is transient. Budget unknown, or monthly 1,000 with the key. Specialty: docs, with the technical cue. |
| `pkg-go` | `GET https://pkg.go.dev/v1/search?q=…&limit=…` (falls back to `/v1beta/search` on 404) | Keyless, 45 requests a second per address block. Items `{packagePath, modulePath, version, synopsis, importedByCounts}`. Hits link `https://pkg.go.dev/<packagePath>`; the snippet is the synopsis with the module version and import count; no dates. Unmetered. Specialty: code, with the Go cue. |
| `baidu` | `POST https://qianfan.baidubce.com/v2/ai_search/web_search`, `Authorization: Bearer <QIANFAN_API_KEY>` (`bce-v3/…`) | Body `{messages: [{role: "user", content}], resource_type_filter: [{type: "web", top_k}], search_filter?}`; the service cuts a query past 72 units (a CJK character counts 2). Answer `references[]` `{title, url, snippet or content, date, website}`. Errors come as HTTP 429 with `RATE_LIMIT_SEARCH_QPS` (`throttled`), `QUOTA_USER_DAILY_FREE` or `BILLING_INSUFFICIENT_BALANCE` (`quota`), 401 216003 (not transient), and some as HTTP 200 with a `code` in the body (`InvalidArgument` is `rejected`, `InternalError` transient, 276003 and 276004 not transient), so the body's `code` is read before the results. Free 1,500 a month released by the day: budget daily 50. Registration needs a mainland China phone number. Enabled only with the key. Specialty: every kind, for `chinese` queries. |
| `bocha` | `POST https://api.bocha.cn/v1/web-search`, `Authorization: Bearer <BOCHA_API_KEY>` | Body `{query, count, freshness?, include?}`; answer `data.webPages.value[]` `{name, url, snippet, datePublished}`. 401 is a not-transient failure, 403 ("not enough money") is `quota`, 429 is `throttled`. A trial pack of 1,000 calls, then CNY 0.036 a call from a prepaid balance: budget `paid`. Enabled only with the key. Specialty: every kind, for `chinese` queries. |
| `tavily` | REST, key in `TAVILY_API_KEY` | 1,000 credits a month. Disabled without the key. |
| `exa` | REST, key in `EXA_API_KEY` | Monthly free credit. Semantic only. Specialty: similar. Disabled without the key. |
| `tinyfish` | `GET https://api.search.tinyfish.ai`, header `X-API-Key`, key in `TINYFISH_API_KEY` | Free at 30 searches a minute and 500 an hour, so `unmetered`. General. HTTP 402 is `quota`. `site` is sent as a `site:` operator in the query: the `include_domains` parameter was ignored by the live API on 2026-11-17. Disabled without the key. |
| `deepseek` | `POST https://api.deepseek.com/v1/tools/search`, bearer key in `DEEPSEEK_API_KEY` | `paid`, $0.75 per 1,000 successful requests. HTTP 402 means no balance: `failed`, not transient. General. Disabled without the key. |
| `parallel` with `PARALLEL_API_KEY` | `POST https://api.parallel.ai/v1/search`, header `x-api-key`, mode `fast` | Replaces the anonymous endpoint when the key is set. Monthly free credit, about 5,000 searches: `monthly`. |

Reading a page (`src/read/`): `https://r.jina.ai/<url>` (keyless, 20 requests a minute; with `JINA_API_KEY` as a bearer key, 500 a minute), Parallel `web_fetch`, and with `TINYFISH_API_KEY` present `POST https://api.fetch.tinyfish.ai` (1,000 URLs a day; it reports a failed URL inside an HTTP 200 body). That is the registry order. The readers are tried in the order of the search plan, by the same comparator (`compareRanked`): readers saving allowance go behind the others, then the lower recent latency (steps of 250 ms, 1.5 s for a reader without samples), then budget type, then registry order; a reader has no quality score. A reader in cooldown is still tried, after all the others and in the same order among themselves. A reader whose budget cannot be read is left out of that read, with one line on stderr; when that leaves none, the answer is `unreadable` with nothing asked. Measured on 2026-11-17: Jina median 1.4 s with a 90th percentile of 4.5 s, and one raw HTML page; keyed Parallel fetch 1.3 s; TinyFish fetch 2.4 s; an independent extraction test found Jina keeps the most boilerplate, so it no longer comes first by position. Same `Outcome` discipline with a `page` variant in place of `hits`. Readers run one after the other, each under the per-call timeout; the search deadline does not apply. A page that Parallel returns as excerpts without its full content is marked `excerpt`, so the caller knows it is not the whole page. The page text passes "Untrusted text" before it is cut to `max_chars`; a cut page is marked `truncated`.

```ts
interface ReadResponse {
  verdict: "read" | "unreadable";
  page: { url: string; title: string | null; text: string; backend: string; excerpt: boolean; truncated: boolean } | null;
  asked: { backend: string; outcome: string; latencyMs: number }[];
  warnings: ("injection_sanitized")[];
  elapsedMs: number;
  cached?: { ageMs: number };   // answered from the answer cache; `asked` is that of the original read
}

interface AgentReadView {
  verdict: "read" | "unreadable";
  url: string;
  title?: string;
  text?: string;
  excerpt?: true;
  truncated?: true;
  warnings?: ("injection_sanitized")[];
  asked?: Record<string, string>;   // only when unreadable
  cached?: true;
}
```

Latency seen through a proxied connection, for proportion only: a cold first request took 1.4 to 3.2 s, a warm one 0.9 s (`you`) and 1.0 to 1.3 s (`parallel`). Keeping connections and sessions warm in a long-lived process matters more than any routing choice, so the server warms every enabled backend at start and the CLI is not the fast path.

## Keys

Keys are read through `src/keys/` only: the environment first, then `$SEARCH_ROUTER_HOME/keys.env`. The file holds one `NAME=value` per line; it is written with mode 0600 in a directory of mode 0700, and a write is refused when that directory is inside a git work tree, so a key cannot be committed by accident. A name may have an alias that is read after it (`TYPESAFE_API_KEY` for `JEV_API_KEY`).

Known names: `TAVILY_API_KEY`, `EXA_API_KEY`, `PARALLEL_API_KEY`, `TINYFISH_API_KEY`, `DEEPSEEK_API_KEY`, `GEMINI_API_KEY`, `JEV_API_KEY`, `OPENROUTER_API_KEY`, `GITHUB_TOKEN`, `STACKEXCHANGE_KEY`, `CONTEXT7_API_KEY`, `OPENALEX_API_KEY`, `SEMANTIC_SCHOLAR_API_KEY`, `JINA_API_KEY`, `QIANFAN_API_KEY`, `BOCHA_API_KEY`.

`src/keys/catalog.ts` is the one list of providers that take a key: per provider its key names, what it adds, its free tier, the page where a key is made, the prefix a pasted key can be recognised by, and how to check a key with one call. `key list`, `doctor` and the onboarding page all read it.

A pasted key is recognised only by a documented prefix that one provider uses (`AIza` Gemini, `sk-or-v1-` OpenRouter, `tvly-` Tavily, `github_pat_` and `ghp_` GitHub, `ctx7sk-` Context7, `jina_` Jina, `bce-v3/` Qianfan). A key that matches no prefix, or more than one provider (`sk-` alone), needs its name.

## Key onboarding page

`search-router auth` opens a page in the browser where the user signs in to providers and pastes keys, and exits when the user is done.

- The process listens on `127.0.0.1`, on a port the system picks, and prints `http://127.0.0.1:<port>/#<token>`. The token is random per start; it lives in the URL fragment, which the browser never sends in a request or a `Referer`. Every API request carries it in the `x-search-router-auth` header and is refused (403) without it.
- Requests whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>` are refused (no DNS rebinding); state-changing requests need a JSON body and, when the browser sends an `Origin`, the page's own origin. Bodies are at most 16 KiB.
- Responses carry `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and a content security policy that allows only the page's own script and style (by nonce) and requests to itself.
- The page lists every provider of the catalog, grouped as search, page reading and decision, one row each: what it adds and whether a key is set and where from (environment or file, with its length, never the value), or, without a key, whether the provider is off or runs on its keyless limit. Add key (Change once a key is saved) unfolds a field to paste the key, with Save, the free tier, a link to its key page (opened with `noopener noreferrer`) and, for a saved key, Remove. Test shows once a key is set. A key from the environment is changed there: its row offers Test only. A row shows no action until the page has the key state. One more field at the top takes any key and recognises it by prefix.
- Saving writes through the key store's writer (0600 file in a 0700 directory, refused inside a git work tree). No value is ever sent back to the page, written to a log or printed.
- Test runs one real call for that provider (a one-result search, a one-question decision, or a read of `https://example.com/`) only when the user presses it. It is written to the ledger as spend, and sets no cooldown, so a key fixed a minute later is not left resting.
- OpenRouter offers a sign-in while it has no key: the page asks the process for an authorization URL (`https://openrouter.ai/auth` with `callback_url=http://localhost:<port>/oauth/openrouter`, an S256 code challenge from a fresh 32-byte verifier and a random `state`), the browser goes there, and the callback exchanges the code (`POST https://openrouter.ai/api/v1/auth/keys` with the code and the verifier) for a key that is saved as `OPENROUTER_API_KEY`. The callback is accepted only with the `state` this process issued, once.
- The process exits when the page says it is done, or after 15 minutes without a request.

## Fault injection

`SEARCH_ROUTER_FAULTS="you=quota,parallel=failed"` makes the executor record that outcome for the named backend without calling it. It exists for the exhaustion drill and for tests. Runtime drills (`createRuntime` with non-empty `SEARCH_ROUTER_FAULTS`) use an isolated in-memory ledger so simulated faults never write cooldowns into `$SEARCH_ROUTER_HOME/ledger.db`, and bypass the answer cache.

## Interfaces

- CLI: `search-router search <query> [--need quick|verify] [--after YYYY-MM-DD] [--site DOMAIN] [--new-name NAME] [--max N] [--json] [--verbose] [--no-cache] [--no-daemon]`, `read <url> [--json] [--verbose] [--max-chars N] [--no-cache] [--no-daemon]` (`N` is a whole number from 200 to 200,000, default 20,000), `doctor` (per backend, reader and decision provider: enabled, key status from the catalog (set from the environment or the file, with its length, unset, or not needed), cooldown, budget left, recent latency; decision providers also show today's calls and the last outcome; `--json` prints `{backends, decision}`), `ledger [--today]`, `key list | set <NAME> [--clipboard] | add [--clipboard] | import-env [NAME...] | unset <NAME>` (`list` shows name, source and length; `set` and `add` take the value from a hidden prompt, a pipe or the clipboard, never from an argument; `add` recognises the provider by prefix), `auth [--no-open]`.
  `--json` prints the agent view as JSON; `--verbose` prints the full response (with `--json`, as JSON). The text output is made from the agent view.
  `search-router` is the launcher `bin/search-router`; `bun run src/cli.ts <command>` runs the same code from source ("Running the CLI").
- MCP stdio server: `bun run src/server/main.ts`, tools `search` and `read` with the request fields above, named in snake_case as tool arguments (`new_name`, `max_results`, `max_chars`), plus `verbose` on both. Tool results are compact JSON text of the agent view (the full response with `verbose: true`). The two tool definitions stay under 1,600 characters of JSON together: they are sent to the model in every session that registers the server. `max_chars` is a whole number from 200 to 200,000, default 20,000; one parser (`src/read/request.ts`) validates it for the CLI, the MCP tool and the background process's `/read`, with the same message everywhere. Readers, backends, the decision router and the ledger are created once per process, so warmed sessions are reused.

## Running the CLI

The CLI runs from source, with no build step. `bin/search-router` is a small POSIX `sh` launcher, committed. It finds the repository from its own location, following symlinks to itself, so a user installs it by symlinking it into a directory on `PATH`. It takes `bun` from `PATH`, then `/opt/homebrew/bin/bun`, then `$HOME/.bun/bin/bun` (exit 127 with a message when there is none), and runs `bun run <repository>/src/cli.ts` with its arguments.

## Background process

The CLI is the main way in: any agent that can run a command can use it, where an MCP server is only seen by sessions that registered it. A new process per search would open a new connection to every service each time (measured: 1.1 to 1.4 s for the first request on a connection, 0.2 s after that), so `search` and `read` are answered by a background process that keeps sessions and connections warm. Code in `src/daemon/`.

- The background process listens on `127.0.0.1` on a port the system picks, never on another address. Unix sockets are not used: a sandboxed caller cannot bind or reach one.
- State file `$SEARCH_ROUTER_HOME/daemon-<fingerprint>.json`, mode 0600: `{pid, port, token, build, startedAt}`. Every request carries the token in a header; a request without it gets 401. The token is random per start and is never printed.
- Fingerprint: the first 12 hex characters of a SHA-256 over what makes two callers interchangeable: the proxy variables, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `SEARCH_ROUTER_HEDGE_MS`, `SEARCH_ROUTER_PAID`, `SEARCH_ROUTER_DECISION`, `SEARCH_ROUTER_DECISION_PROVIDERS`, `SEARCH_ROUTER_OPENROUTER_MODELS`, `SEARCH_ROUTER_CACHE_TTL_S`, `SEARCH_ROUTER_CALL_TIMEOUT_MS`, `SEARCH_ROUTER_DEADLINE_MS`, and the values of the key variables set in the environment (an empty value counts as unset). Callers with different fingerprints get different background processes. Only the hash leaves the process.
- A process makes network requests on behalf of every caller with the same fingerprint, from wherever it was started: one started by a caller outside a sandbox answers a sandboxed caller with the same fingerprint, and that caller's searches and reads reach the network through it. The reach is limited to the router's own services, the same backends, readers and decision providers the in-process path uses; the process fetches nothing else and opens no local file or address for a caller.
- Started as `<bun> <entry file> daemon run` with `/` as its working folder, where the entry file is the file the caller itself runs (`Bun.main`, `src/cli.ts` for the CLI), never a path computed from the repository. `daemon run` is internal and is not in the usage text. A single-file bundle of the CLI was measured on 2026-11-17 and saved about 10 ms per call, so it was not adopted.
- Build: the newest modification time among the source files and `package.json`, and the Bun version that runs the code. A caller whose build differs from the state file's asks that process to stop and starts a new one, so neither a code change nor a runtime upgrade leaves an old process answering.
- `search` and `read` in the CLI: with a live process for the caller's fingerprint and build, send the request there and print its answer exactly as the in-process path would. Otherwise answer in-process as before and start a background process for the next call, detached, without waiting for it. An error talking to a process never makes the call fail: the caller answers in-process instead. What the caller does with the state file depends on the error. A refused connection or a 401 means the file is stale and the caller removes it. After a timeout or a 5xx (or an answer it cannot read) the caller asks the process for its health: one that does not answer is dead and its file is removed; one that answers is alive and keeps its file, so `daemon status` and `daemon stop` still see it and no second process starts beside it, and after a timeout it is also asked to stop, as it did not serve in time. A file is removed only if it is still the one that was read (same pid and token), so a file another process wrote in the meantime stays.
- What remains: when a process accepted a request and then failed to answer it (a timeout, a 5xx, or an answer the caller cannot read), the caller runs the search once more in-process. That one call can spend allowance twice, including one paid call, writes two ledger rows, and takes the wait for the process plus the in-process run, so it is slower than it would have been without the background process. It is at most one extra run per call: the caller does not ask the process again.
- `/stop` (also from `daemon stop`, and when a newer build replaces an older process) stops listening at once and lets requests already in flight finish before the process closes, for at most the longest a request may run (the larger of the search deadline and three read timeouts) plus 5 seconds. Only what is still running then is cut off.
- The CLI never uses the background process when `SEARCH_ROUTER_FAULTS` is set, when `SEARCH_ROUTER_DAEMON=off`, or with `--no-daemon`.
- A starting process that finds a live one with the same fingerprint and build exits at once. It warms its backends, readers and decision providers like the MCP server does (unless `SEARCH_ROUTER_NO_WARM` is set), and exits after 30 minutes without a request, removing its state file. `SEARCH_ROUTER_DAEMON_IDLE_MIN` changes that: a positive number of minutes up to 1440; anything else is an error when the process starts (it exits with status 2 and the message), and `daemon start` reports it instead of waiting.
- Endpoints, all `POST` with a JSON body except health: `/search` (the request fields, and `noCache`), `/read` (`{url, maxChars, noCache}`), `GET /health` (`{pid, build, startedAt, requests, logLines}`; `logLines` is absent from a process that has no log), `/stop`. Answers are the full objects the in-process path produces; the caller makes the agent view.
- Log: the process keeps its error output in `$SEARCH_ROUTER_HOME/daemon-<fingerprint>.log`, mode 0600, opened for append. It is the process's standard error: `console.error`, `console.warn` and writes to `stderr` become one line each, `<UTC time> <message>`, redacted as in "Execution" and cut at 2,000 characters; the crash guard writes there too. When the process starts and the file is over 256 KiB, it is cut to its last 64 KiB, from a line start. A folder that cannot be written means no log, and the process runs on. Bun's own fatal output (a crash of the runtime itself) is not captured: the child's file descriptor 2 stays closed to `/dev/null`. A process that loses the start race to another one with the same fingerprint opens, and may trim, the log before it exits.
- CLI: `daemon status` (running or not, pid, port, uptime, requests served, the log path and the number of lines the process wrote since it started, or `no log`; never the token), `daemon stop`, `daemon start` (start and wait until it answers). Status and stop cover every process in the home, whatever its fingerprint, because callers with different environments each have their own. `doctor` gains one line per process with the same status, log path and line count included (none in `--json`: its shape is unchanged).
- The background process and the in-process path share the ledger file; both write it under WAL.

## Evaluation

Two kinds of evaluation, both under `eval/`.

Offline, in the test suite, no network:

- `eval/sanitize/`: labelled hits and pages, spam and injection positives next to hard negatives (security articles quoting injections, documentation showing role tags in code, chat transcripts, release notes). The suite reports precision and recall of `filtered_spam` and of each injection level, and fails when a hard negative is neutralized.
- `eval/policy.test.ts`: the routing decisions for a labelled query set: which backends the plan puts first (specialist routing), which searches pair-start, and which skip or run the decision gate, against fixtures, so a change in policy shows up as a diff in numbers.

Live, run by hand (`bun run eval`): `eval/queries.jsonl`, 20 public, generic queries spread over the kinds, with warm connections:

- each general backend alone;
- the router;
- the router with its first choice forced to `quota`.

It reports, per mode: share of queries with at least 3 hits, median and p95 latency, which backend answered, calls spent per backend, decision calls per provider and how often the gate ran. Output goes to `$SEARCH_ROUTER_HOME/eval/` as JSON and a Markdown table, outside the repository. The run must stay inside the free daily allowances, so it is 20 queries and is not repeated in a loop.
