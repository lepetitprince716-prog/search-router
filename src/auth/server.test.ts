import { afterEach, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { CATALOG } from "../keys/catalog.ts";
import { api, boot, fileText, stopAll, type Booted } from "./harness.ts";
import { MAX_BODY_BYTES, TOKEN_HEADER } from "./server.ts";

afterEach(stopAll);
describe("listening and token", () => {
  test("listens on 127.0.0.1 on a system port and puts a 32-byte base64url token in the fragment only", async () => {
    const b = await boot();
    const url = new URL(b.server.url);
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.port).toBe(String(b.server.port));
    expect(b.server.port).toBeGreaterThan(0);
    expect(url.pathname).toBe("/");
    expect(url.search).toBe("");
    expect(b.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(b.token, "base64url").length).toBe(32);
  });

  test("is not reachable on the IPv6 loopback, so it is bound to 127.0.0.1 and not to every address", async () => {
    const b = await boot();
    await expect(fetch(`http://[::1]:${b.server.port}/`)).rejects.toThrow();
    expect((await fetch(`${b.base}/`)).status).toBe(200);
  });

  test("nothing in the server, sign-in or command code writes to the console", async () => {
    for (const name of ["server.ts", "oauth.ts", "command.ts", "page.ts"]) {
      expect(await Bun.file(join(import.meta.dir, name)).text()).not.toMatch(/console\.|process\.std(out|err)/);
    }
  });

  test("each start draws a new token from the injected random source", async () => {
    let n = 0;
    const random = (bytes: number) => new Uint8Array(bytes).fill(++n);
    const one = await boot({ deps: { random } });
    const two = await boot({ deps: { random } });
    expect(one.token).not.toBe(two.token);
  });

  test("an API request without the token, or with a wrong one, is refused with 403", async () => {
    const b = await boot();
    const bare = await fetch(`${b.base}/api/state`);
    expect(bare.status).toBe(403);
    for (const wrong of ["", "x", b.token.slice(1), `${b.token}x`, b.token.replace(/^./, (c) => (c === "A" ? "B" : "A"))]) {
      expect((await api({ ...b, token: wrong }, "/api/state")).status).toBe(403);
    }
    const posted = await api({ ...b, token: "nope" }, "/api/save", { id: "exa", value: "test-key-000" });
    expect(posted.status).toBe(403);
    expect(fileText(b)).toBe("");
    expect((await api(b, "/api/state")).status).toBe(200);
  });
});

describe("Host and Origin", () => {
  test("a Host other than 127.0.0.1:<port> or localhost:<port> is refused, on the page and the API", async () => {
    const b = await boot();
    for (const host of ["evil.example", `evil.example:${b.server.port}`, "127.0.0.1", `127.0.0.1:${b.server.port + 1}`, `[::1]:${b.server.port}`]) {
      expect((await fetch(`${b.base}/`, { headers: { host } })).status).toBe(403);
      expect((await api(b, "/api/state", undefined, { host })).status).toBe(403);
    }
    expect((await fetch(`${b.base}/`, { headers: { host: `localhost:${b.server.port}` } })).status).toBe(200);
    expect((await api(b, "/api/state", undefined, { host: `localhost:${b.server.port}` })).status).toBe(200);
  });

  test("an Origin other than the page's own is refused; the page's own origin and no Origin pass", async () => {
    const b = await boot();
    for (const origin of ["https://evil.example", "null", `http://127.0.0.1:${b.server.port + 1}`, `https://127.0.0.1:${b.server.port}`]) {
      const response = await api(b, "/api/save", { id: "exa", value: "test-key-000" }, { origin });
      expect(response.status).toBe(403);
    }
    expect(fileText(b)).toBe("");
    expect((await api(b, "/api/save", { id: "exa", value: "test-key-000" }, { origin: `http://127.0.0.1:${b.server.port}` })).status).toBe(200);
    expect((await api(b, "/api/save", { id: "exa", value: "test-key-111" }, { origin: `http://localhost:${b.server.port}` })).status).toBe(200);
    expect((await api(b, "/api/save", { id: "exa", value: "test-key-222" })).status).toBe(200);
  });
});

describe("request bodies", () => {
  test("a state-changing request that is not application/json is refused and changes nothing", async () => {
    const b = await boot();
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", ""]) {
      const response = await fetch(`${b.base}/api/save`, {
        method: "POST",
        headers: { [TOKEN_HEADER]: b.token, "content-type": type },
        body: JSON.stringify({ id: "exa", value: "test-key-000" }),
      });
      expect(response.status).toBe(415);
    }
    expect(fileText(b)).toBe("");
    expect((await api(b, "/api/save", { id: "exa", value: "test-key-000" }, { "content-type": "application/json; charset=utf-8" })).status).toBe(200);
  });

  test("a body over 16 KiB is refused; one at the limit is read", async () => {
    const b = await boot();
    const over = JSON.stringify({ id: "exa", value: "test-key-000", pad: "x".repeat(MAX_BODY_BYTES) });
    const refused = await api(b, "/api/save", over);
    expect(refused.status).toBe(413);
    expect(fileText(b)).toBe("");
    const head = JSON.stringify({ id: "exa", value: "test-key-000", pad: "" });
    const atLimit = JSON.stringify({ id: "exa", value: "test-key-000", pad: "x".repeat(MAX_BODY_BYTES - head.length) });
    expect(atLimit.length).toBe(MAX_BODY_BYTES);
    expect((await api(b, "/api/save", atLimit)).status).toBe(200);
  });

  test("malformed JSON, a non-object, an unknown provider and a wrong method are refused", async () => {
    const b = await boot();
    expect((await api(b, "/api/save", "{not json")).status).toBe(400);
    expect((await api(b, "/api/save", "[]")).status).toBe(400);
    expect((await api(b, "/api/save", { id: "nope", value: "test-key-000" })).status).toBe(400);
    expect((await api(b, "/api/save", { id: "exa", value: 5 })).status).toBe(400);
    expect((await api(b, "/api/save")).status).toBe(405);
    expect((await api(b, "/api/state", {})).status).toBe(405);
    expect((await api(b, "/api/nothing", {})).status).toBe(404);
    expect((await fetch(`${b.base}/`, { method: "POST" })).status).toBe(405);
    expect(fileText(b)).toBe("");
  });
});

describe("response headers", () => {
  const SECURITY = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  };

  test("every response carries the security headers, refusals included", async () => {
    const b = await boot();
    const responses = [
      await fetch(`${b.base}/`),
      await api(b, "/api/state"),
      await fetch(`${b.base}/api/state`),
      await fetch(`${b.base}/missing`),
      await fetch(`${b.base}/`, { headers: { host: "evil.example" } }),
      await api(b, "/api/save", "x".repeat(MAX_BODY_BYTES + 1)),
    ];
    for (const response of responses) {
      for (const [name, value] of Object.entries(SECURITY)) expect(response.headers.get(name)).toBe(value);
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    }
  });

  test("the page's policy allows only its own nonce, and the nonce is new on every request", async () => {
    const b = await boot();
    const nonces: string[] = [];
    for (let i = 0; i < 2; i++) {
      const response = await fetch(`${b.base}/`);
      const policy = response.headers.get("content-security-policy") ?? "";
      const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1] ?? "";
      expect(nonce.length).toBeGreaterThanOrEqual(16);
      expect(policy).toBe(
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
      );
      const text = await response.text();
      expect(text).toContain(`<style nonce="${nonce}">`);
      expect(text).toContain(`<script nonce="${nonce}">`);
      expect(text.match(/<script/g)?.length).toBe(1);
      expect(text.match(/<style/g)?.length).toBe(1);
      nonces.push(nonce);
    }
    expect(nonces[0]).not.toBe(nonces[1]);
  });
});

describe("the page and the state", () => {
  test("GET / needs no token and holds the catalog but no key status", async () => {
    const empty = await boot();
    const set = await boot({ env: { EXA_API_KEY: "test-key-env-000" }, preset: "TAVILY_API_KEY=test-key-000\n" });
    const page = async (b: Booted) => (await (await fetch(`${b.base}/`)).text()).replace(/nonce-[^']+'|nonce="[^"]+"/g, "nonce");
    const a = await page(empty);
    const c = await page(set);
    expect(c).toBe(a);
    for (const entry of CATALOG) {
      expect(a).toContain(`data-id="${entry.id}"`);
      expect(a).toContain(`href="${entry.keyPage}"`);
    }
    expect(c).not.toContain("test-key");
    expect(c).not.toContain("16 chars");
  });

  test("/api/state gives every provider's source and length, never a value", async () => {
    const b = await boot({ env: { EXA_API_KEY: "test-key-env-000" }, preset: "TAVILY_API_KEY=test-key-000\n" });
    const response = await api(b, "/api/state");
    const text = await response.text();
    const body = JSON.parse(text) as { ok: boolean; providers: { id: string; status: { source: string; length: number } }[] };
    expect(body.ok).toBe(true);
    expect(body.providers.map((p) => p.id)).toEqual(CATALOG.map((e) => e.id));
    const byId = new Map(body.providers.map((p) => [p.id, p.status]));
    expect(byId.get("exa")).toEqual({ source: "env", length: 16 });
    expect(byId.get("tavily")).toEqual({ source: "file", length: 12 });
    expect(byId.get("jina")).toEqual({ source: "unset", length: 0 });
    expect(text).not.toContain("test-key");
  });
});

describe("saving and removing", () => {
  test("Save writes a 0600 file and answers with source and length only", async () => {
    const b = await boot();
    const response = await api(b, "/api/save", { id: "exa", value: "  test-key-000 \n" });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ ok: true, id: "exa", status: { source: "file", length: 12 } });
    expect(text).not.toContain("test-key-000");
    expect(fileText(b)).toBe("EXA_API_KEY=test-key-000\n");
    expect(statSync(b.file).mode & 0o777).toBe(0o600);
  });

  test("a value the store refuses is not written and not echoed", async () => {
    const b = await boot();
    for (const value of ["test key 000", "", "test-key-000\nOTHER=1"]) {
      const response = await api(b, "/api/save", { id: "exa", value });
      const text = await response.text();
      expect(response.status).toBe(400);
      if (value !== "") expect(text).not.toContain("test");
    }
    expect(fileText(b)).toBe("");
  });

  test("a key whose prefix names another provider is not saved under this one", async () => {
    const b = await boot();
    const response = await api(b, "/api/save", { id: "exa", value: "tvly-test-key-000" });
    const text = await response.text();
    expect(response.status).toBe(400);
    expect(text).toContain("Tavily");
    expect(text).not.toContain("tvly-test-key-000");
    expect(fileText(b)).toBe("");
  });

  test("Remove takes the key out of the file and keeps other lines", async () => {
    const b = await boot({ preset: "EXA_API_KEY=test-key-000\nJINA_API_KEY=jina_test-key-111\n" });
    const response = await api(b, "/api/remove", { id: "exa" });
    expect(await response.json()).toEqual({ ok: true, id: "exa", status: { source: "unset", length: 0 } });
    expect(fileText(b)).toBe("JINA_API_KEY=jina_test-key-111\n");
  });

  test("a key from the environment shows source env, also after a file value is saved under it", async () => {
    const b = await boot({ env: { GEMINI_API_KEY: "test-key-env-000" } });
    const response = await api(b, "/api/save", { id: "gemini", value: "test-key-file-0000" });
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ ok: true, id: "gemini", status: { source: "env", length: 16 } });
    expect(text).not.toContain("test-key");
    expect(fileText(b)).toBe("GEMINI_API_KEY=test-key-file-0000\n");
  });

  test("the any-key field saves a key it recognises under that provider", async () => {
    const b = await boot();
    const response = await api(b, "/api/save-any", { value: "tvly-test-key-000" });
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ ok: true, id: "tavily", status: { source: "file", length: 17 } });
    expect(text).not.toContain("tvly-test-key-000");
    expect(fileText(b)).toBe("TAVILY_API_KEY=tvly-test-key-000\n");
  });

  test("the any-key field writes nothing and echoes nothing when it cannot tell the provider", async () => {
    const b = await boot();
    const response = await api(b, "/api/save-any", { value: "test-key-000" });
    const text = await response.text();
    expect(response.status).toBe(400);
    expect(text).toContain("its provider's own field");
    expect(text).not.toContain("test-key-000");
    expect(fileText(b)).toBe("");
  });
});

describe("Test", () => {
  test("the probe runs only when Test is pressed, for that provider", async () => {
    const b = await boot();
    await fetch(`${b.base}/`);
    await api(b, "/api/state");
    await api(b, "/api/save", { id: "exa", value: "test-key-000" });
    await api(b, "/api/remove", { id: "exa" });
    await api(b, "/api/save-any", { value: "tvly-test-key-000" });
    expect(b.probed).toEqual([]);
    const response = await api(b, "/api/test", { id: "exa" });
    expect(await response.json()).toEqual({ ok: true, passed: true, detail: "1 result" });
    expect(b.probed).toEqual(["exa"]);
  });

  test("a failed or throwing probe is reported, and a key value in its detail is hidden", async () => {
    const leaky = await boot({ preset: "EXA_API_KEY=test-key-000000\n", probe: async () => ({ ok: false, detail: "rejected test-key-000000" }) });
    const leakText = await (await api(leaky, "/api/test", { id: "exa" })).text();
    expect(JSON.parse(leakText)).toEqual({ ok: true, passed: false, detail: "rejected [key]" });
    const throwing = await boot({ probe: async () => Promise.reject(new Error("socket closed")) });
    expect(await (await api(throwing, "/api/test", { id: "jina" })).json()).toEqual({ ok: true, passed: false, detail: "the test could not run: socket closed" });
  });
});

describe("exit", () => {
  test("/api/done answers, closes the server and resolves done", async () => {
    const b = await boot();
    const response = await api(b, "/api/done", {});
    expect(await response.json()).toEqual({ ok: true });
    expect(await b.server.done).toBe("done");
    await expect(fetch(`${b.base}/`)).rejects.toThrow();
  });

  test("a quiet period of idleMs resolves done as idle; requests push it back", async () => {
    const b = await boot({ deps: { idleMs: 150 } });
    const started = Date.now();
    for (let i = 0; i < 3; i++) {
      await Bun.sleep(80);
      await fetch(`${b.base}/`);
    }
    expect(await b.server.done).toBe("idle");
    expect(Date.now() - started).toBeGreaterThanOrEqual(240 + 150);
  });
});
