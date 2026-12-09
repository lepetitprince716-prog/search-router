// Recorded and guessed service responses for the tests. A fixture file is
// `src/<feature>/fixtures/<subject>/<case>.json`; `record.ts` writes the recorded ones, by hand, from the live service.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stubFetch, type RecordedRequest } from "../stub.ts";

export type FixtureBody = { json: unknown } | { text: string };

export interface Exchange {
  /** Request headers are kept only by name from a short list; credentials never. */
  request: { method: string; url: string; headers?: Record<string, string>; body?: unknown };
  response: { status: number; headers: Record<string, string>; body: FixtureBody };
}

/**
 * What the adapter made of the exchanges when they were recorded; replaying them must give the same. `type` is the
 * outcome type (`hits`, `empty`, `throttled`, `page`, `answered`, ...); `count` is the number of hits, or of
 * characters for a page.
 */
export interface Observed {
  type: string;
  count?: number;
}

interface Common {
  subject: string;
  case: string;
  /** The query, the URL read, or the question set asked. Public words only. */
  input: string;
  /** Names of the keys the adapter had when the exchanges were made; replay hands it a stand-in value for each. */
  keys: string[];
  exchanges: Exchange[];
  observed: Observed;
  note?: string;
}

/** Recorded from the live service on `recordedAt` (UTC date), key values replaced by `[key]`. */
export interface RecordedFixture extends Common {
  provenance: "recorded";
  recordedAt: string;
}

/** Written by hand from the service's documentation or an error report: not seen on the wire. */
export interface GuessedFixture extends Common {
  provenance: "guessed";
  /** The documentation URL or the reason the shape is believed. */
  basis: string;
}

export type Fixture = RecordedFixture | GuessedFixture;

/** Reads `<dir>/fixtures/<subject>/<name>.json`; `dir` is the test file's `import.meta.dir`. */
export function loadFixture(dir: string, subject: string, name: string): Fixture {
  return JSON.parse(readFileSync(join(dir, "fixtures", subject, `${name}.json`), "utf8")) as Fixture;
}

export function responseOf(exchange: Exchange): Response {
  const { status, headers, body } = exchange.response;
  const text = "json" in body ? JSON.stringify(body.json) : body.text;
  return new Response(text, { status, headers });
}

/**
 * A `fetch` that answers the fixture's exchanges in order and keeps the requests it was sent. A request beyond the
 * recorded ones, or one to another endpoint (method, origin and path) than recorded, throws: the adapter changed.
 */
export function replay(fixture: Fixture): { fetchImpl: typeof fetch; calls: RecordedRequest[] } {
  let next = 0;
  return stubFetch((request) => {
    const exchange = fixture.exchanges[next++];
    if (exchange === undefined) throw new Error(`${fixture.subject}/${fixture.case}: request ${next} was not recorded`);
    if (endpoint(request.method, request.url) !== endpoint(exchange.request.method, exchange.request.url)) {
      throw new Error(`${fixture.subject}/${fixture.case}: request ${next} went to ${endpoint(request.method, request.url)}`);
    }
    return responseOf(exchange);
  });
}

function endpoint(method: string, url: string): string {
  const u = new URL(url);
  return `${method.toUpperCase()} ${u.origin}${u.pathname}`;
}
