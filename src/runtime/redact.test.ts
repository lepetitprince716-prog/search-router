import { describe, expect, test } from "bun:test";
import { createKeyStore } from "../keys/store.ts";
import { errorLine, keyValues, MAX_LINE_CHARS, redact } from "./redact.ts";

describe("redact", () => {
  test("a URL loses its query string and fragment but keeps host and path", () => {
    expect(redact("failed: https://api.example.test/v1/search?q=my+private+words&api_key=abc123#frag now")).toBe("failed: https://api.example.test/v1/search now");
    expect(redact("GET http://example.test?x=1")).toBe("GET http://example.test");
  });

  test("a URL loses its credentials (a proxy login)", () => {
    const out = redact("proxy http://user:p4ssw0rd@127.0.0.1:8080/ refused"); // betterleaks:allow
    expect(out).toBe("proxy http://127.0.0.1:8080/ refused");
    expect(redact("http://user:p?ss@host/path?x=1")).toBe("http://host/path"); // betterleaks:allow
  });

  test("header and key-like values are hidden, with and without a scheme word", () => {
    const text = [
      "Authorization: Bearer abcdef123456",
      "authorization=Basic dXNlcjpwYXNz",
      "Proxy-Authorization: Basic Zm9vOmJhcg==",
      "x-api-key: sk-live-0123456789",
      "x-goog-api-key: test-goog-012345",
      "Cookie: session=abc",
      "token=ghp_abcdefghijklmnop",
      "password: hunter2hunter2",
      "bare Bearer zzzzzzzzzz1234 inside",
    ].join(" | ");
    const out = redact(text);
    for (const value of ["abcdef123456", "dXNlcjpwYXNz", "Zm9vOmJhcg", "sk-live-0123456789", "test-goog-012345", "session=abc", "ghp_abcdefghijklmnop", "hunter2hunter2", "zzzzzzzzzz1234"]) {
      expect(out).not.toContain(value);
    }
    expect(out).toContain("[hidden]");
  });

  test("each shape of a secret in a header or key value is hidden on its own", () => {
    const cases: { text: string; secret: string; expected?: string }[] = [
      { text: `{ 'x-api-key': 'abcdef12345' }`, secret: "abcdef12345", expected: "{ 'x-api-key': [hidden] }" },
      { text: `{"Authorization":"Token zzzzzz123"}`, secret: "zzzzzz123", expected: `{"Authorization":[hidden]}` },
      { text: `{ "authorization": "Bearer test-key-000", "accept": "json" }`, secret: "test-key-000", expected: `{ "authorization": [hidden], "accept": "json" }` },
      { text: `body was {\\"api_key\\":\\"test-key-001\\",\\"q\\":1}`, secret: "test-key-001" },
      { text: `{ "password": "two words here", "ok": true }`, secret: "two words" }, // betterleaks:allow
      { text: "Authorization:Token abcdefgh", secret: "abcdefgh", expected: "Authorization:[hidden]" },
      { text: "Authorization: Token abcdefgh", secret: "abcdefgh", expected: "Authorization: [hidden]" },
      { text: "Authorization: Basic dXNlcjpwYXNz", secret: "dXNlcjpwYXNz" },
      { text: "Authorization: test-key-002", secret: "test-key-002" },
      { text: "Authorization: Bearer test-key-003 and more", secret: "test-key-003", expected: "Authorization: [hidden] and more" },
      { text: "Cookie: a=1; sessionid=test-key-004", secret: "test-key-004", expected: "Cookie: [hidden]" },
      { text: "Cookie: a=1; b=2; c=test-key-005", secret: "a=1" },
      { text: "Set-Cookie: sid=test-key-006; Path=/; HttpOnly", secret: "test-key-006", expected: "Set-Cookie: [hidden]" },
      { text: `{ cookie: 'a=1; sessionid=test-key-007' }`, secret: "test-key-007", expected: "{ cookie: [hidden] }" },
      { text: "failed api.host/search?key=test-key-008&q=private words", secret: "test-key-008", expected: "failed api.host/search words" },
      { text: "failed api.host/search?key=test-key-009&q=private", secret: "private", expected: "failed api.host/search" },
      { text: "GET 127.0.0.1:8080/v1?token=test-key-010", secret: "test-key-010", expected: "GET 127.0.0.1:8080/v1" },
      { text: "GET localhost:3000/x#access=test-key-011", secret: "test-key-011", expected: "GET localhost:3000/x" },
      { text: "GET api.host?key=test-key-012", secret: "test-key-012", expected: "GET api.host" },
      { text: "token: test-key-013", secret: "test-key-013", expected: "token: [hidden]" },
    ];
    for (const { text, secret, expected } of cases) {
      const out = redact(text);
      expect(out).not.toContain(secret);
      if (expected !== undefined) expect(out).toBe(expected);
    }
  });

  test("a line with nothing secret in it comes out unchanged", () => {
    for (const line of [
      "ledger: could not read state, searching without it: Error: boom",
      "search: executor error, ending the search: TypeError: undefined is not iterable",
      "backend exa answered 429 after 812 ms, retry in 20 s",
      "is it version 1.20? yes, e.g. example.com? then see https://example.test/docs",
      "optional chaining error.message?.length is not the case here",
      "cookies: 3 and keys: 2, tokens used 40",
      "the key was missing: EXA_API_KEY",
      "read src/route/execute.ts:237 and 1.5 x median",
    ]) {
      expect(redact(line)).toBe(line);
    }
  });

  test("a held key value is replaced wherever it appears, also without a label", () => {
    const key = "tvly-0123456789abcdef";
    expect(redact(`backend said ${key} is wrong, ${key}!`, [key])).toBe("backend said [key] is wrong, [key]!");
  });

  test("a value shorter than six characters is left alone: it would match ordinary words", () => {
    expect(redact("the abc test", ["abc"])).toBe("the abc test");
  });

  test("control characters and line breaks become one line", () => {
    expect(redact("one\ntwo\r\nthree\u0000\u001b[31m")).not.toMatch(/[\n\r\u0000\u001b]/);
  });

  test("errorLine takes the message only, never the stack, and is at most 300 characters", () => {
    const error = new Error(`boom ${"x".repeat(1000)}`);
    const line = errorLine("uncaught exception: ", error);
    expect(line.startsWith("uncaught exception: boom x")).toBe(true);
    expect(line.length).toBe(MAX_LINE_CHARS);
    expect(errorLine("p: ", new Error("a")).includes("    at ")).toBe(false);
  });

  test("errorLine accepts what is not an Error", () => {
    expect(errorLine("p: ", "plain https://x.test/?key=abc")).toBe("p: plain https://x.test/");
    expect(errorLine("p: ", { toString: () => "token=abcdefgh" })).toBe("p: token=[hidden]");
    expect(errorLine("p: ", undefined)).toBe("p: undefined");
  });

  test("keyValues reads the store when asked, so a key set later is covered", () => {
    let value: string | undefined;
    const store = createKeyStore({ env: (name) => (name === "EXA_API_KEY" ? value : undefined), home: "/nonexistent/search-router-test" });
    const secrets = keyValues(store);
    expect(secrets()).toEqual([]);
    value = "exa-0123456789";
    expect(secrets()).toEqual(["exa-0123456789"]);
    expect(redact("failed with exa-0123456789", secrets())).toBe("failed with [key]");
  });
});
