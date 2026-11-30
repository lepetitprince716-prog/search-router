import { describe, expect, test } from "bun:test";
import { classify } from "../query/classify.ts";
import { REQUEST } from "../route/fakes.ts";
import { ALL_KINDS, chineseQuery } from "./chinese.ts";

const NOW = new Date("2026-11-29T00:00:00Z");
const fits = (query: string) => chineseQuery({ ...REQUEST, query }, classify(query, NOW));

describe("chineseQuery", () => {
  test("Chinese queries fit, whatever their kind", () => {
    for (const query of ["北京今天的天气预报怎么样", "如何配置反向代理", "量子计算最新进展", "微信小程序开发教程", "2026年最新的显卡推荐"]) {
      expect(fits(query)).toBe(true);
    }
  });

  test("English and technical queries do not", () => {
    for (const query of ["how to configure nginx reverse proxy", "react useEffect cleanup", "TypeError: undefined is not a function", "retrieval augmented generation survey", "weather in beijing"]) {
      expect(fits(query)).toBe(false);
    }
  });

  test("a Chinese query that asks for English sources does not", () => {
    expect(fits("react hooks 官方文档 in english")).toBe(false);
  });

  test("the list covers every kind exactly once", () => {
    expect([...ALL_KINDS].sort()).toEqual(["code", "discussion", "docs", "entity", "error", "news", "other", "paper", "similar"]);
    expect(new Set(ALL_KINDS).size).toBe(ALL_KINDS.length);
  });
});
