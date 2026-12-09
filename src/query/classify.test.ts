import { describe, expect, test } from "bun:test";
import type { Kind } from "../outcome.ts";
import { classify } from "./classify.ts";

const NOW = new Date("2026-11-17T12:00:00Z");

describe("kind", () => {
  const cases: [string, Kind][] = [
    ["hedged requests tail latency", "other"],
    ["TypeError: undefined is not a function", "error"],
    ["npm ERR! code ENOENT", "error"],
    ["python Traceback most recent call last", "error"],
    ["pnpm install failed to resolve peer dependency", "error"],
    ["构建报错 cannot resolve module", "error"],
    ["error: linker `cc` not found rust", "error"],
    ["fatal: not a git repository", "error"],
    ["error[E0502]: cannot borrow `v` as mutable", "error"],
    ["TS2345: Argument of type 'string' is not assignable", "error"],
    ["error CS0103 the name does not exist in the current context", "error"],
    ["alternatives to Notion", "similar"],
    ["sites like arxiv", "similar"],
    ["类似 Notion 的软件", "similar"],
    ["arxiv attention is all you need", "paper"],
    ["study on sleep and memory", "paper"],
    ["on calibration of modern neural networks paper", "paper"],
    ["attention mechanisms survey papers", "paper"],
    ["graph neural networks papers?", "paper"],
    ["paper towel brands", "other"],
    ["大模型综述 论文", "paper"],
    ["reddit best mechanical keyboard", "discussion"],
    ["bun vs deno", "other"],
    ["opinions on bun vs deno", "discussion"],
    ["anyone tried hetzner for gpu", "discussion"],
    ["openai announced new model", "news"],
    ["apple released a new laptop", "news"],
    ["vite 6 release notes", "docs"],
    ["某公司融资 新闻", "news"],
    ["github rate limiter typescript", "code"],
    ["source code of sqlite wal", "code"],
    ["bun sqlite documentation", "docs"],
    ["react tutorial", "docs"],
    ["how to configure nginx", "docs"],
    ["who is Ada Lovelace", "entity"],
    ["什么是 CRDT", "entity"],
  ];
  test.each(cases)("%s -> %s", (query, kind) => {
    expect(classify(query, NOW).kind).toBe(kind);
  });

  test("an error pattern outranks a topic word", () => {
    expect(classify("github action TypeError cannot read properties", NOW).kind).toBe("error");
  });

  test.each(["panic: index out of range", "panic: runtime error: index out of range", "not found: foo bar"])(
    "%s is an error even with whitespace after the colon",
    (query) => {
      expect(classify(query, NOW).kind).toBe("error");
    },
  );
});

describe("E-prefixed errors and acronyms", () => {
  test.each([
    ["EMNLP 2024 papers on retrieval", "paper"],
    ["EPUB reader library", "code"],
    ["EBITDA margin explained", "other"],
    ["EULA example", "other"],
    ["ECMAScript specification", "other"],
  ] as [string, Kind][])("%s is classified as %s and is not exact", (query, kind) => {
    expect(classify(query, NOW)).toMatchObject({ kind, exact: false });
  });

  test.each(["ENOENT", "ECONNREFUSED", "EACCES", "EADDRINUSE", "EIO", "E2BIG", "E1234"])("%s is an exact error code", (code) => {
    expect(classify(code, NOW)).toMatchObject({ kind: "error", exact: true });
  });
});

describe("exact", () => {
  test.each([
    ['"tail at scale" paper', true],
    ["use_state_hook", true],
    ["getUser2Name cleanup", true],
    ["v8Engine flags", true],
    ["useEffect cleanup", false],
    ["macOS sonoma update", false],
    ["iPhone battery life", false],
    ["node 22.11.0 release", true],
    ["ENOENT no such file", true],
    ["ORA-00942 table missing", true],
    ["TS2307 cannot find module", true],
    ["at Object.run (/app/index.js:10:5)", true],
    ['File "main.py", line 3', true],
    ["std::vector reserve", true],
    ["array.map() undefined", true],
    ["com.example.app.Main crash", true],
    ["hedged requests tail latency", false],
    ["best pizza in rome", false],
    ["what is the capital of france", false],
  ] as [string, boolean][])("%s -> %p", (query, exact) => {
    expect(classify(query, NOW).exact).toBe(exact);
  });
});

describe("recencyDays", () => {
  test.each([
    ["latest bun release", 30],
    ["news today", 1],
    ["what happened this week", 7],
    ["this month in ai", 31],
    ["最新 显卡", 30],
    ["今天 天气", 1],
    ["best phones 2026", 365],
    ["best phones 2025", 730],
    ["best phones 2019", null],
    ["hedged requests tail latency", null],
    ["latest news today", 1],
  ] as [string, number | null][])("%s -> %p", (query, days) => {
    expect(classify(query, NOW).recencyDays).toBe(days);
  });

  test("the year rule follows the clock", () => {
    expect(classify("phones 2026", new Date("2027-03-01T00:00:00Z")).recencyDays).toBe(730);
  });
});

describe("chinese", () => {
  test.each([
    ["如何配置反向代理", true],
    ["如何配置 nginx 反向代理", true],
    ["如何使用 React useState hook 管理状态", false],
    ["怎么用 Bun 的 sqlite 模块 in english", false],
    ["hedged requests", false],
    ["我", false],
  ] as [string, boolean][])("%s -> %p", (query, chinese) => {
    expect(classify(query, NOW).chinese).toBe(chinese);
  });
});
