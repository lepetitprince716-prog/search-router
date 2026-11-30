// `search-router auth` (SPEC "Key onboarding page"): a page on 127.0.0.1 where the user pastes keys and tests them.
// Every API request carries the per-start token from the URL fragment; key values come in and are never sent back.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { CATALOG, catalogEntry, type CatalogEntry } from "../keys/catalog.ts";
import { detectKeyName } from "../keys/detect.ts";
import { writeKeyFile } from "../keys/keyfile.ts";
import { keyValue } from "../keys/names.ts";
import type { KeyStore } from "../keys/store.ts";
import { errorLine, keyValues, MAX_LINE_CHARS, redact } from "../runtime/redact.ts";
import { CALLBACK_PATH, createOpenRouterSignIn } from "./oauth.ts";
import { renderCallbackPage, renderPage, type CallbackOutcome } from "./page.ts";

export const TOKEN_HEADER = "x-search-router-auth";
export const DEFAULT_IDLE_MS = 15 * 60_000;
export const MAX_BODY_BYTES = 16 * 1024;
/** How long a finished server lets answers already on their way out leave before it closes every connection. */
const CLOSE_GRACE_MS = 500;

export type ProbeResult = { ok: true; detail: string } | { ok: false; detail: string };
/** One real call for the catalog provider `id`, run only when the user presses Test. */
export type Probe = (id: string) => Promise<ProbeResult>;

export interface AuthServerDeps {
  keys: KeyStore;
  probe: Probe;
  /** Used for the OpenRouter code exchange. */
  fetchImpl?: typeof fetch;
  idleMs?: number;
  now?: () => number;
  random?: (bytes: number) => Uint8Array;
}

export type AuthExit = "done" | "idle";

export interface AuthServer {
  /** `http://127.0.0.1:<port>/#<token>`: the only place the token is shown. */
  url: string;
  port: number;
  done: Promise<AuthExit>;
  /** Closes at once; `done` resolves as "done". */
  stop(): void;
}

const BASE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

const htmlPolicy = (nonce: string): string =>
  `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;
const OTHER_POLICY = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, "content-type": "application/json; charset=utf-8", "content-security-policy": OTHER_POLICY },
  });
}

const refusal = (status: number, error: string): Response => json(status, { ok: false, error });

function html(nonce: string, body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { ...BASE_HEADERS, "content-type": "text/html; charset=utf-8", "content-security-policy": htmlPolicy(nonce) },
  });
}

const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();

type Action =
  | { type: "save"; entry: CatalogEntry; value: string }
  | { type: "remove"; entry: CatalogEntry }
  | { type: "save-any"; value: string }
  | { type: "test"; entry: CatalogEntry }
  | { type: "oauth-start" }
  | { type: "done" };

type Parsed = { ok: true; action: Action } | { ok: false; error: string };

const ACTION_PATHS = new Set(["/api/save", "/api/remove", "/api/save-any", "/api/test", "/api/oauth/openrouter/start", "/api/done"]);

function parseAction(path: string, body: Record<string, unknown>): Parsed {
  const entry = (): CatalogEntry | null => (typeof body.id === "string" ? (catalogEntry(body.id) ?? null) : null);
  const value = typeof body.value === "string" ? body.value : null;
  switch (path) {
    case "/api/save": {
      const e = entry();
      if (e === null) return { ok: false, error: "unknown provider" };
      if (value === null) return { ok: false, error: "value must be a string" };
      return { ok: true, action: { type: "save", entry: e, value } };
    }
    case "/api/remove":
    case "/api/test": {
      const e = entry();
      if (e === null) return { ok: false, error: "unknown provider" };
      return { ok: true, action: { type: path === "/api/remove" ? "remove" : "test", entry: e } };
    }
    case "/api/save-any":
      if (value === null) return { ok: false, error: "value must be a string" };
      return { ok: true, action: { type: "save-any", value } };
    case "/api/oauth/openrouter/start":
      return { ok: true, action: { type: "oauth-start" } };
    case "/api/done":
      return { ok: true, action: { type: "done" } };
    default:
      return { ok: false, error: "not found" };
  }
}

/** The JSON object of a state-changing request, or the refusal. The body is never echoed. */
async function readBody(req: Request): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const type = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") return { ok: false, response: refusal(415, "the body must be application/json") };
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return { ok: false, response: refusal(413, `the body is over ${MAX_BODY_BYTES} bytes`) };
  const bytes = await req.arrayBuffer();
  if (bytes.byteLength > MAX_BODY_BYTES) return { ok: false, response: refusal(413, `the body is over ${MAX_BODY_BYTES} bytes`) };
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false, response: refusal(400, "the body is not valid JSON") };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, response: refusal(400, "the body must be a JSON object") };
  return { ok: true, body: body as Record<string, unknown> };
}

const entryForKey = (name: string): CatalogEntry | undefined => CATALOG.find((entry) => entry.key === name);

export async function startAuthServer(deps: AuthServerDeps): Promise<AuthServer> {
  const random = deps.random ?? ((n: number) => randomBytes(n));
  const idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
  const token = Buffer.from(random(32)).toString("base64url");
  const tokenDigest = sha256(token);
  const { keys, probe } = deps;
  const signIn = createOpenRouterSignIn({ fetchImpl: deps.fetchImpl ?? fetch, now: deps.now ?? Date.now, random });

  let inFlight = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let finished = false;
  let resolveDone: (exit: AuthExit) => void = () => {};
  const done = new Promise<AuthExit>((resolve) => {
    resolveDone = resolve;
  });

  const status = (entry: CatalogEntry) => {
    const s = keys.status(entry.key);
    return { source: s.source, length: s.length };
  };

  function write(entry: CatalogEntry, value: string | null): Response {
    const written = writeKeyFile(keys.path, new Map([[entry.key, value]]));
    if (!written.ok) return refusal(500, written.error);
    return json(200, { ok: true, id: entry.id, status: status(entry) });
  }

  function save(entry: CatalogEntry, raw: string): Response {
    const value = keyValue(raw);
    if (!value.ok) return refusal(400, `Not saved: ${value.error}.`);
    const detected = detectKeyName(value.value);
    if (detected.ok && detected.name !== entry.key) {
      return refusal(400, `Not saved: this looks like a ${entryForKey(detected.name)?.label ?? detected.name} key. Paste it in that provider's field.`);
    }
    return write(entry, value.value);
  }

  function saveAny(raw: string): Response {
    const value = keyValue(raw);
    if (!value.ok) return refusal(400, `Not saved: ${value.error}.`);
    const detected = detectKeyName(value.value);
    const entry = detected.ok ? entryForKey(detected.name) : undefined;
    if (!detected.ok || entry === undefined) {
      const why = !detected.ok && detected.reason === "ambiguous" ? "this key's prefix fits more than one provider" : "the provider cannot be told from this key's prefix";
      return refusal(400, `Not saved: ${why}. Paste it in its provider's own field.`);
    }
    return write(entry, value.value);
  }

  async function test(entry: CatalogEntry): Promise<Response> {
    const secrets = keyValues(keys);
    try {
      const result = await probe(entry.id);
      return json(200, { ok: true, passed: result.ok, detail: redact(result.detail, secrets()).slice(0, MAX_LINE_CHARS) });
    } catch (error) {
      return json(200, { ok: true, passed: false, detail: errorLine("the test could not run: ", error, secrets()) });
    }
  }

  async function act(action: Action): Promise<Response> {
    switch (action.type) {
      case "save":
        return save(action.entry, action.value);
      case "remove":
        return write(action.entry, null);
      case "save-any":
        return saveAny(action.value);
      case "test":
        return test(action.entry);
      case "oauth-start":
        return json(200, { ok: true, url: signIn.start(port) });
      case "done":
        // The answer leaves first.
        setTimeout(() => finish("done", true), 10);
        return json(200, { ok: true });
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A Test may wait on a slow provider.
    idleTimeout: 120,
    // Above MAX_BODY_BYTES, so an oversized body gets this server's own refusal and headers.
    maxRequestBodySize: 4 * MAX_BODY_BYTES,
    async fetch(req) {
      inFlight++;
      clearTimeout(idleTimer);
      try {
        return await handle(req);
      } finally {
        inFlight--;
        if (!finished) armIdle();
      }
    },
  });
  const port = server.port as number;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set([...hosts].map((host) => `http://${host}`));

  function tokenOk(req: Request): boolean {
    const given = req.headers.get(TOKEN_HEADER);
    return given !== null && timingSafeEqual(sha256(given), tokenDigest);
  }

  function keepSignedInKey(key: string): CallbackOutcome {
    const value = keyValue(key);
    if (!value.ok) return { ok: false, error: `The key OpenRouter sent was refused: ${value.error}.` };
    const written = writeKeyFile(keys.path, new Map([["OPENROUTER_API_KEY", value.value]]));
    if (!written.ok) return { ok: false, error: `Signed in, but the key was not saved: ${written.error}` };
    const shadowed = keys.status("OPENROUTER_API_KEY").source === "env";
    return { ok: true, note: shadowed ? "The OPENROUTER_API_KEY environment variable is used while it is set." : "" };
  }

  // A top-level navigation back from OpenRouter: it cannot carry the token, so the one-time state is the check.
  async function callback(url: URL): Promise<Response> {
    const result = await signIn.finish(url.searchParams.get("code"), url.searchParams.get("state"));
    const outcome: CallbackOutcome = result.ok ? keepSignedInKey(result.key) : result;
    const nonce = Buffer.from(random(16)).toString("base64");
    return html(nonce, renderCallbackPage(nonce, outcome), outcome.ok ? 200 : 400);
  }

  async function handle(req: Request): Promise<Response> {
    // A page on another site that rebinds its name to 127.0.0.1 still sends its own name here.
    if (!hosts.has((req.headers.get("host") ?? "").toLowerCase())) return refusal(403, "unexpected Host");
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === CALLBACK_PATH) {
      if (req.method !== "GET") return refusal(405, "method not allowed");
      return callback(url);
    }
    if (path === "/") {
      if (req.method !== "GET") return refusal(405, "method not allowed");
      const nonce = Buffer.from(random(16)).toString("base64");
      return html(nonce, renderPage(nonce));
    }
    if (!path.startsWith("/api/")) return refusal(404, "not found");
    if (!tokenOk(req)) return refusal(403, "missing or wrong token");
    const origin = req.headers.get("origin");
    if (origin !== null && !origins.has(origin)) return refusal(403, "unexpected Origin");
    if (path === "/api/state") {
      if (req.method !== "GET") return refusal(405, "method not allowed");
      return json(200, { ok: true, providers: CATALOG.map((entry) => ({ id: entry.id, status: status(entry) })) });
    }
    if (!ACTION_PATHS.has(path)) return refusal(404, "not found");
    if (req.method !== "POST") return refusal(405, "method not allowed");
    const read = await readBody(req);
    if (!read.ok) return read.response;
    const parsed = parseAction(path, read.body);
    if (!parsed.ok) return refusal(400, parsed.error);
    return act(parsed.action);
  }

  function armIdle(): void {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => (inFlight > 0 ? armIdle() : finish("idle", true)), idleMs);
  }

  function finish(exit: AuthExit, graceful: boolean): void {
    if (finished) return;
    finished = true;
    clearTimeout(idleTimer);
    if (!graceful) {
      void server.stop(true);
      resolveDone(exit);
      return;
    }
    void (async () => {
      await Promise.race([server.stop(), Bun.sleep(CLOSE_GRACE_MS)]);
      await server.stop(true);
      resolveDone(exit);
    })();
  }

  armIdle();
  return { url: `http://127.0.0.1:${port}/#${token}`, port, done, stop: () => finish("done", false) };
}
