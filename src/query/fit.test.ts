import { describe, expect, test } from "bun:test";
import { goCue, projectCue, technicalCue } from "./fit.ts";

describe("projectCue", () => {
  test("a query that asks for a project to use", () => {
    for (const q of ["open source rust crate for parsing toml", "github go library for hedged http requests", "python package for pdf parsing", "a cli for jq-like yaml queries", "开源中文分词库对比", "ripgrep source code", "redis 源码解析"]) {
      expect(projectCue(q)).toBe(true);
    }
  });

  test("how-to and error queries are not asking for a project", () => {
    for (const q of ["how to configure nginx reverse proxy", "error: linker `cc` not found rust", "tailwind css grid-template-columns documentation"]) {
      expect(projectCue(q)).toBe(false);
    }
  });
});

describe("goCue", () => {
  test("Go language phrasing", () => {
    for (const q of ["golang retry with backoff", "go library for hedged http requests", "structured logging in go", "go module proxy setup"]) {
      expect(goCue(q)).toBe(true);
    }
  });

  test("the English verb is not the language", () => {
    for (const q of ["places to go in kyoto", "go to definition shortcut vscode", "ready to go"]) {
      expect(goCue(q)).toBe(false);
    }
  });
});

describe("technicalCue", () => {
  test("identifiers and technology words", () => {
    for (const q of ["useEffect cleanup function", "bun sqlite prepared statement example", "configure nginx reverse proxy", "asyncio.wait_for timeout", "next.js app router middleware"]) {
      expect(technicalCue(q)).toBe(true);
    }
  });

  test("everyday guides are not technical", () => {
    for (const q of ["tax filing guide for freelancers", "sourdough starter guide", "how to tie a bowline knot"]) {
      expect(technicalCue(q)).toBe(false);
    }
  });
});
