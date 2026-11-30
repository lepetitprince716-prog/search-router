import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { api, boot, fileText, stopAll, type Booted } from "./harness.ts";
import { codeChallenge, EXCHANGE_URL, STATE_TTL_MS } from "./oauth.ts";

afterEach(stopAll);

interface Exchange {
  url: string;
  method: string;
  contentType: string | null;
  body: { code: string; code_verifier: string; code_challenge_method: string };
}

const KEY = "sk-or-v1-test-key-000";
const CODE = "test-code-000";

/** A stand-in for OpenRouter's key exchange that records every call. */
function fakeOpenRouter(answer: () => Response | Promise<Response> = () => Response.json({ key: KEY })) {
  const calls: Exchange[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      contentType: new Headers(init?.headers).get("content-type"),
      body: JSON.parse(String(init?.body)),
    });
    return answer();
  }) as typeof fetch;
  return { calls, fetchImpl };
}

async function startSignIn(b: Booted): Promise<URL> {
  const response = await api(b, "/api/oauth/openrouter/start", {});
  expect(response.status).toBe(200);
  const body = (await response.json()) as { ok: boolean; url: string };
  return new URL(body.url);
}

const callback = (b: Booted, query: string, host = `localhost:${b.server.port}`): Promise<Response> =>
  fetch(`${b.base}/oauth/openrouter${query}`, { headers: { host } });

describe("starting the OpenRouter sign-in", () => {
  test("needs the token", async () => {
    const b = await boot();
    expect((await fetch(`${b.base}/api/oauth/openrouter/start`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(403);
  });

  test("returns the authorization URL with a localhost callback, an S256 challenge of a fresh 32-byte verifier, and a random state", async () => {
    const or = fakeOpenRouter();
    const b = await boot({ deps: { fetchImpl: or.fetchImpl } });
    const url = await startSignIn(b);
    expect(`${url.origin}${url.pathname}`).toBe("https://openrouter.ai/auth");
    expect([...url.searchParams.keys()].sort()).toEqual(["callback_url", "code_challenge", "code_challenge_method", "key_label", "state"]);
    expect(url.searchParams.get("callback_url")).toBe(`http://localhost:${b.server.port}/oauth/openrouter`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("key_label")).toBe("search-router");
    const state = url.searchParams.get("state")!;
    expect(Buffer.from(state, "base64url").length).toBe(32);
    const challenge = url.searchParams.get("code_challenge")!;
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

    expect((await callback(b, `?code=${CODE}&state=${state}`)).status).toBe(200);
    const verifier = or.calls[0]!.body.code_verifier;
    expect(Buffer.from(verifier, "base64url").length).toBe(32);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(codeChallenge(verifier)).toBe(challenge);
    expect(new URL(b.server.url).hash.slice(1)).not.toBe(state);
  });

  test("every start issues a new state and verifier", async () => {
    const b = await boot();
    const one = await startSignIn(b);
    const two = await startSignIn(b);
    expect(one.searchParams.get("state")).not.toBe(two.searchParams.get("state"));
    expect(one.searchParams.get("code_challenge")).not.toBe(two.searchParams.get("code_challenge"));
  });

  test("the RFC 7636 example verifier gives the documented challenge", () => {
    expect(codeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("the OpenRouter callback", () => {
  test("with the issued state it exchanges the code and saves the key, showing neither key, code nor token", async () => {
    const or = fakeOpenRouter();
    const b = await boot({ deps: { fetchImpl: or.fetchImpl } });
    const state = (await startSignIn(b)).searchParams.get("state")!;
    const response = await callback(b, `?code=${CODE}&state=${state}`);
    const page = await response.text();
    expect(response.status).toBe(200);
    expect(page).toContain("OPENROUTER_API_KEY");
    expect(page).toContain("You can close this tab.");
    for (const secret of [KEY, CODE, b.token, state]) expect(page).not.toContain(secret);
    expect(response.headers.get("content-security-policy")).toContain("script-src 'nonce-");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(or.calls).toEqual([
      { url: EXCHANGE_URL, method: "POST", contentType: "application/json", body: { code: CODE, code_verifier: or.calls[0]!.body.code_verifier, code_challenge_method: "S256" } },
    ]);
    expect(fileText(b)).toBe(`OPENROUTER_API_KEY=${KEY}\n`);
    expect(statSync(b.file).mode & 0o777).toBe(0o600);
    const state2 = JSON.parse(await (await api(b, "/api/state")).text()) as { providers: { id: string; status: unknown }[] };
    expect(state2.providers.find((p) => p.id === "openrouter")?.status).toEqual({ source: "file", length: KEY.length });
  });

  test("a state used once is refused the second time, without a second exchange", async () => {
    const or = fakeOpenRouter();
    const b = await boot({ deps: { fetchImpl: or.fetchImpl } });
    const state = (await startSignIn(b)).searchParams.get("state")!;
    expect((await callback(b, `?code=${CODE}&state=${state}`)).status).toBe(200);
    const again = await callback(b, `?code=test-code-111&state=${state}`);
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("already used");
    expect(or.calls.length).toBe(1);
  });

  test("a state this process did not issue, or none, is refused without an exchange", async () => {
    const or = fakeOpenRouter();
    const b = await boot({ deps: { fetchImpl: or.fetchImpl } });
    await startSignIn(b);
    for (const query of [`?code=${CODE}&state=${"A".repeat(43)}`, `?code=${CODE}`, `?code=${CODE}&state=`, ""]) {
      const response = await callback(b, query);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(CODE);
    }
    expect(or.calls).toEqual([]);
    expect(fileText(b)).toBe("");
  });

  test("a state older than 10 minutes is refused and spent", async () => {
    const or = fakeOpenRouter();
    let now = 1_000_000;
    const b = await boot({ deps: { fetchImpl: or.fetchImpl, now: () => now } });
    const state = (await startSignIn(b)).searchParams.get("state")!;
    now += STATE_TTL_MS + 1;
    const late = await callback(b, `?code=${CODE}&state=${state}`);
    expect(late.status).toBe(400);
    expect(await late.text()).toContain("more than 10 minutes old");
    now -= STATE_TTL_MS;
    expect((await callback(b, `?code=${CODE}&state=${state}`)).status).toBe(400);
    expect(or.calls).toEqual([]);
  });

  test("a state within 10 minutes is accepted", async () => {
    const or = fakeOpenRouter();
    let now = 1_000_000;
    const b = await boot({ deps: { fetchImpl: or.fetchImpl, now: () => now } });
    const state = (await startSignIn(b)).searchParams.get("state")!;
    now += STATE_TTL_MS;
    expect((await callback(b, `?code=${CODE}&state=${state}`)).status).toBe(200);
  });

  test("a refused exchange shows the reason, not the code, and saves nothing", async () => {
    for (const status of [400, 403]) {
      const or = fakeOpenRouter(() => Response.json({ error: { message: `bad ${CODE}` } }, { status }));
      const b = await boot({ deps: { fetchImpl: or.fetchImpl } });
      const state = (await startSignIn(b)).searchParams.get("state")!;
      const response = await callback(b, `?code=${CODE}&state=${state}`);
      const page = await response.text();
      expect(response.status).toBe(400);
      expect(page).toContain(`HTTP ${status}`);
      expect(page).not.toContain(CODE);
      expect(fileText(b)).toBe("");
    }
  });

  test("an unreachable OpenRouter or an answer without a key saves nothing", async () => {
    const answers = [() => Promise.reject(new Error(`connect failed ${CODE}`)), () => Response.json({}), () => new Response("not json")];
    for (const answer of answers) {
      const or = fakeOpenRouter(answer);
      const b = await boot({ deps: { fetchImpl: or.fetchImpl } });
      const state = (await startSignIn(b)).searchParams.get("state")!;
      const response = await callback(b, `?code=${CODE}&state=${state}`);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(CODE);
      expect(fileText(b)).toBe("");
    }
  });

  test("a foreign Host is refused before the state is looked at", async () => {
    const or = fakeOpenRouter();
    const b = await boot({ deps: { fetchImpl: or.fetchImpl } });
    const state = (await startSignIn(b)).searchParams.get("state")!;
    expect((await callback(b, `?code=${CODE}&state=${state}`, "evil.example")).status).toBe(403);
    expect(or.calls).toEqual([]);
    expect((await callback(b, `?code=${CODE}&state=${state}`)).status).toBe(200);
  });
});
