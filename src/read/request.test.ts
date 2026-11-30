import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandler, TOKEN_HEADER } from "../daemon/handler.ts";
import { stubAnswerer } from "../daemon/fakes.ts";
import { callTool } from "../server/tools.ts";
import { DEFAULT_MAX_CHARS, MAX_MAX_CHARS, MIN_MAX_CHARS, parseReadRequest } from "./request.ts";

const URL = "https://example.com/page";
const RANGE_ERROR = `max chars must be a whole number from ${MIN_MAX_CHARS} to ${MAX_MAX_CHARS}`;

describe("parseReadRequest", () => {
  test("the limits are the documented ones: default 20,000, from 200 to 200,000", () => {
    expect(DEFAULT_MAX_CHARS).toBe(20_000);
    expect(MIN_MAX_CHARS).toBe(200);
    expect(MAX_MAX_CHARS).toBe(200_000);
  });

  test("no limit given: the request is valid and leaves the default to the reader", () => {
    expect(parseReadRequest({ url: URL })).toEqual({ ok: true, url: URL, maxChars: undefined });
    expect(parseReadRequest({ url: URL, maxChars: undefined })).toEqual({ ok: true, url: URL, maxChars: undefined });
    expect(parseReadRequest({ url: URL, maxChars: null })).toEqual({ ok: true, url: URL, maxChars: undefined });
  });

  test.each([MIN_MAX_CHARS, 201, 20_000, MAX_MAX_CHARS - 1, MAX_MAX_CHARS])("%d is accepted as it is", (maxChars) => {
    expect(parseReadRequest({ url: URL, maxChars })).toEqual({ ok: true, url: URL, maxChars });
  });

  test.each([MIN_MAX_CHARS - 1, 1, 0, -200, MAX_MAX_CHARS + 1, 10 ** 9])("%d is refused, not clamped", (maxChars) => {
    expect(parseReadRequest({ url: URL, maxChars })).toEqual({ ok: false, error: RANGE_ERROR });
  });

  test.each([["a string of digits", "1000"], ["text", "abc"], ["a boolean", true], ["an object", {}], ["a list", [500]], ["not a number", NaN], ["infinity", Infinity], ["a fraction", 500.5]])(
    "%s is refused",
    (_name, maxChars) => {
      expect(parseReadRequest({ url: URL, maxChars })).toEqual({ ok: false, error: RANGE_ERROR });
    },
  );

  test("the URL is checked first and trimmed", () => {
    expect(parseReadRequest({ url: `  ${URL} `, maxChars: 500 })).toEqual({ ok: true, url: URL, maxChars: 500 });
    for (const url of [undefined, "", "not a url", "file:///etc/hosts", "ftp://example.com/", 5, null]) {
      expect(parseReadRequest({ url, maxChars: 500 })).toEqual({ ok: false, error: "url must be an absolute http or https URL" });
    }
  });

  test("a URL with a user name or password is refused before anything else", () => {
    for (const url of ["https://user:pw@example.com/", "https://user@example.com/page"]) {
      expect(parseReadRequest({ url, maxChars: 500 })).toEqual({ ok: false, error: "url must not carry a user name or password" });
    }
  });

  test("a URL on a local or private network is refused, whatever form the address takes", () => {
    const error = "url points to a local or private network address; it is not sent to a reader service";
    for (const url of ["http://localhost:8080/", "http://2130706433/", "http://[::ffff:127.0.0.1]/"]) {
      expect(parseReadRequest({ url, maxChars: 500 })).toEqual({ ok: false, error });
    }
  });

  test("the accepted URL is the serialized one", () => {
    expect(parseReadRequest({ url: "HTTPS://Example.COM" })).toEqual({ ok: true, url: "https://example.com/", maxChars: undefined });
  });
});

describe("the three entrances refuse the same out-of-range value with the same error", () => {
  const OUT_OF_RANGE = [MIN_MAX_CHARS - 1, MAX_MAX_CHARS + 1];

  test.each(OUT_OF_RANGE)("MCP tool, max_chars %d: a tool error, nothing is read", async (value) => {
    const stub = stubAnswerer();
    const result = await callTool("read", { url: URL, max_chars: value }, stub);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(RANGE_ERROR);
    expect(stub.read_).toEqual([]);
  });

  test("MCP tool: the edges pass the value through unchanged", async () => {
    const stub = stubAnswerer();
    for (const value of [MIN_MAX_CHARS, MAX_MAX_CHARS]) expect((await callTool("read", { url: URL, max_chars: value }, stub)).isError).toBeUndefined();
    expect(stub.read_.map((r) => r.maxChars)).toEqual([MIN_MAX_CHARS, MAX_MAX_CHARS]);
  });

  describe("background process /read", () => {
    const TOKEN = "test-token-0123456789";
    function post(handle: ReturnType<typeof createHandler>, body: unknown) {
      return handle(new Request("http://127.0.0.1/read", { method: "POST", body: JSON.stringify(body), headers: { [TOKEN_HEADER]: TOKEN } }));
    }
    function handlerFor(answerer: ReturnType<typeof stubAnswerer>) {
      return createHandler({ answerer, token: TOKEN, pid: 1, build: "b", startedAt: 0, onRequest: () => () => {}, onStop: () => {} });
    }

    test.each(OUT_OF_RANGE)("maxChars %d: 400 with the same text, nothing is read", async (value) => {
      const stub = stubAnswerer();
      const res = await post(handlerFor(stub), { url: URL, maxChars: value });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: RANGE_ERROR });
      expect(stub.read_).toEqual([]);
    });

    test("the edges pass the value through unchanged", async () => {
      const stub = stubAnswerer();
      const handle = handlerFor(stub);
      for (const value of [MIN_MAX_CHARS, MAX_MAX_CHARS]) expect((await post(handle, { url: URL, maxChars: value })).status).toBe(200);
      expect(stub.read_.map((r) => r.maxChars)).toEqual([MIN_MAX_CHARS, MAX_MAX_CHARS]);
    });
  });

  describe("command line --max-chars", () => {
    // A child process refuses before it reads settings, starts a background process or opens the ledger. Even so it gets
    // no real home, no keys, and every proxy variable points at a port nothing listens on: a child that went on to read a
    // page would have nowhere to connect.
    const CLI = join(import.meta.dir, "..", "cli.ts");
    const DEAD_PROXY = "http://127.0.0.1:9";
    let home: string;
    beforeAll(() => {
      home = mkdtempSync(join(tmpdir(), "sr-read-request-"));
    });
    afterAll(() => rmSync(home, { recursive: true, force: true }));

    async function cli(...flags: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
      const env: Record<string, string> = { PATH: process.env.PATH ?? "", SEARCH_ROUTER_HOME: home, SEARCH_ROUTER_NO_WARM: "1" };
      for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) env[name] = DEAD_PROXY;
      const proc = Bun.spawn([process.execPath, "run", CLI, "read", URL, "--no-daemon", ...flags], { stdout: "pipe", stderr: "pipe", env });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, stdout, stderr };
    }

    test.each([
      ["199", ["--max-chars", String(MIN_MAX_CHARS - 1)]],
      ["200001", ["--max-chars", String(MAX_MAX_CHARS + 1)]],
      ["0", ["--max-chars", "0"]],
      ["999999999999", ["--max-chars", "999999999999"]],
      ["text", ["--max-chars", "abc"]],
      ["a fraction", ["--max-chars", "500.5"]],
      ["an exponent", ["--max-chars", "1e3"]],
      ["a negative number", ["--max-chars=-500"]],
      ["nothing", ["--max-chars="]],
    ])("%s: exit 2 with the same text, nothing printed on stdout", async (_name, flags) => {
      const { code, stdout, stderr } = await cli(...flags);
      expect(stderr.trim()).toBe(RANGE_ERROR);
      expect(code).toBe(2);
      expect(stdout).toBe("");
    });
  });
});
