// Records one live exchange as a fixture. Run by hand, never from a test:
//
//   bun run src/backends/fixtures/record.ts <subject> <case> <input>
//
// <input> is the query (or, for a reader, the URL) and must be public words. The adapter runs as it does in the
// router, around a `fetch` that passes every request through and keeps it with its answer. Keys come from the
// project's key store; before anything is written, every key value it holds is replaced by `[key]` wherever it
// appears, and request headers are kept only by name from a short list. Prints one line; never a body or a key.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processKeyStore } from "../../keys/store.ts";
import { keyValues } from "../../runtime/redact.ts";
import { replay, type Exchange, type FixtureBody, type RecordedFixture } from "./fixture.ts";
import { NOT_RECORDED, SUBJECTS } from "./subjects.ts";

const KEPT_REQUEST_HEADERS = new Set(["accept", "content-type", "mcp-protocol-version", "mcp-session-id", "x-github-api-version", "x-tavily-access-mode"]);
const KEPT_RESPONSE_HEADERS = new Set([
  "content-type",
  "mcp-session-id",
  "retry-after",
  "ratelimit-remaining",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-ratelimit-resource",
]);
/** A body past this size has its longest arrays halved until it fits, and the fixture says so in `note`. */
const MAX_BODY_CHARS = 64 * 1024;
const TIMEOUT_MS = 20_000;

function hide(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 6) out = out.split(secret).join("[key]");
  return out;
}

function bodyOf(text: string, contentType: string | null): FixtureBody {
  if (contentType?.includes("json")) {
    try {
      return { json: JSON.parse(text) as unknown };
    } catch {
      // Not the JSON it claims to be: keep the text as it came.
    }
  }
  return { text };
}

/** Halves the longest array inside `value` until its JSON fits; says what was cut, or null when nothing was. */
function trim(body: FixtureBody): string | null {
  if (!("json" in body)) return body.text.length > MAX_BODY_CHARS ? "text body over 64 KiB kept whole" : null;
  const cuts: string[] = [];
  while (JSON.stringify(body.json).length > MAX_BODY_CHARS) {
    let longest: { owner: unknown[]; path: string } | null = null;
    const walk = (value: unknown, path: string): void => {
      if (Array.isArray(value)) {
        if (longest === null || value.length > longest.owner.length) longest = { owner: value, path };
        value.forEach((item, i) => walk(item, `${path}[${i}]`));
      } else if (value !== null && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`);
      }
    };
    walk(body.json, "$");
    const found = longest as { owner: unknown[]; path: string } | null;
    if (found === null || found.owner.length < 2) return [...cuts, "body over 64 KiB with no array left to cut"].join("; ");
    const before = found.owner.length;
    found.owner.length = Math.ceil(before / 2);
    cuts.push(`${found.path.replace(/\[\d+\]/g, "[]")} cut from ${before} to ${found.owner.length} items`);
  }
  return cuts.length === 0 ? null : cuts.join("; ");
}

async function main(argv: string[]): Promise<number> {
  const [subjectId, caseName, input] = argv;
  if (subjectId === undefined || caseName === undefined || input === undefined || argv.length !== 3) {
    console.error("usage: bun run src/backends/fixtures/record.ts <subject> <case> <input>");
    console.error(`subjects: ${Object.keys(SUBJECTS).join(", ")}`);
    return 2;
  }
  const notRecorded = NOT_RECORDED[subjectId];
  if (notRecorded !== undefined) {
    console.error(`${subjectId} is not recorded: ${notRecorded}`);
    return 2;
  }
  const subject = SUBJECTS[subjectId];
  if (subject === undefined || !/^[a-z0-9][a-z0-9-]*$/.test(caseName)) {
    console.error(`unknown subject "${subjectId}" or a case name that is not lowercase words joined by "-"`);
    return 2;
  }

  const store = processKeyStore(process.env);
  const secrets = keyValues(store)();
  const keyOf = (name: (typeof subject.keys)[number]) => (subject.keys.includes(name) ? store.get(name) : undefined);
  const exchanges: Exchange[] = [];
  const recording = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await fetch(input, init);
    const text = await response.text();
    const kept: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      if (KEPT_REQUEST_HEADERS.has(name.toLowerCase())) kept[name.toLowerCase()] = hide(value, secrets);
    });
    const answerHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      if (KEPT_RESPONSE_HEADERS.has(name.toLowerCase())) answerHeaders[name.toLowerCase()] = hide(value, secrets);
    });
    const sent = typeof init?.body === "string" ? hide(init.body, secrets) : undefined;
    let requestBody: unknown = sent;
    if (sent !== undefined) {
      try {
        requestBody = JSON.parse(sent);
      } catch {
        // keep the text
      }
    }
    exchanges.push({
      request: {
        method: (init?.method ?? "GET").toUpperCase(),
        url: hide(String(input), secrets),
        headers: kept,
        ...(sent === undefined ? {} : { body: requestBody }),
      },
      response: { status: response.status, headers: answerHeaders, body: bodyOf(hide(text, secrets), response.headers.get("content-type")) },
    });
    return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
  }) as unknown as typeof fetch;

  const live = await subject.run(recording, keyOf, input, AbortSignal.timeout(TIMEOUT_MS));
  const notes = exchanges.map((e) => trim(e.response.body)).filter((n): n is string => n !== null);
  const keys = subject.keys.filter((name) => (store.get(name) ?? "") !== "");
  // A cut body may parse to fewer hits: what the fixture asserts is what the adapter makes of the stored exchanges.
  const standIn = (name: string) => (keys.includes(name as (typeof keys)[number]) ? "stand-in-key-0123456789" : undefined);
  const observed =
    notes.length === 0
      ? live
      : await subject.run(replay({ provenance: "guessed", basis: "", subject: subjectId, case: caseName, input, keys, exchanges, observed: live }).fetchImpl, standIn, input, AbortSignal.timeout(TIMEOUT_MS));
  const fixture: RecordedFixture = {
    provenance: "recorded",
    recordedAt: new Date().toISOString().slice(0, 10),
    subject: subjectId,
    case: caseName,
    input,
    keys,
    exchanges,
    observed,
    ...(notes.length === 0 ? {} : { note: notes.join("; ") }),
  };
  const dir = join(import.meta.dir, "..", "..", subject.feature, "fixtures", subjectId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${caseName}.json`);
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
  const statuses = exchanges.map((e) => e.response.status).join(",");
  console.error(`recorded ${subjectId}/${caseName}: ${exchanges.length} exchange(s), status ${statuses}, observed ${observed.type}${observed.count === undefined ? "" : ` ${observed.count}`}`);
  return 0;
}

process.exit(await main(process.argv.slice(2)));
