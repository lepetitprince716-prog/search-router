import { describe, expect, test } from "bun:test";
import { gateQuestions } from "./questions.ts";
import { JEV, systemOneRequest } from "./systemone.ts";
import type { HttpReply } from "./transport.ts";

const reply = (status: number, json: unknown, headers: Record<string, string> = {}): HttpReply => ({
  status,
  headers: new Headers(headers),
  text: JSON.stringify(json),
  json,
});

const HIT = { title: "T", url: "https://example.test/a", snippet: "S", date: null, backend: "a" };

describe("System One request", () => {
  test("puts the shared text in state, sends a bearer key, and names noul criteria true/false", () => {
    const set = gateQuestions("q", [HIT], null, [0]);
    const { headers, body } = systemOneRequest("jev-1.14.0", set, "test-key-000");
    expect(headers).toEqual({ authorization: "Bearer test-key-000" });
    const b = body as { model: string; state: string; questions: Record<string, { criteria?: Record<string, string> }> };
    expect(b.model).toBe("jev-1.14.0");
    expect(b.state).toBe(set.context);
    expect("input" in b).toBe(false);
    expect(Object.keys(b.questions.i0!.criteria!)).toEqual(["true", "false"]);
    expect(b.questions.answerable!.criteria).toBeUndefined();
  });

  test("Jev is pinned to jev-1.14.0 at the systemone endpoint", () => {
    expect(JEV.models).toEqual(["jev-1.14.0"]);
    expect(JEV.endpoint).toBe("https://api.typesafe.ai/v1/systemone");
    expect(JEV.ledgerId).toBe("jev-decision");
  });
});

describe("Jev errors", () => {
  test("402 is quota, 529 a transient failure, 429 throttled for its retry-after, 401 not transient", () => {
    // guessed (not recorded): Jev's error bodies are not published (https://docs.typesafe.ai/api/errors) and the service is prepaid, so these bodies are made up; the 422 body is assumed to list validation problems.
    expect(JEV.failure(reply(402, { detail: "insufficient credits" }), 0)).toMatchObject({ type: "quota" });
    expect(JEV.failure(reply(529, { detail: "overloaded" }), 0)).toMatchObject({ type: "failed", transient: true });
    expect(JEV.failure(reply(429, { detail: "rate limited" }, { "retry-after": "3" }), 0)).toMatchObject({ type: "throttled", retryAfterMs: 3000 });
    expect(JEV.failure(reply(401, { detail: "invalid key" }), 0)).toMatchObject({ type: "failed", transient: false });
    expect(JEV.failure(reply(422, { detail: [{ loc: ["body", "state"], msg: "Field required", type: "missing" }] }), 0)).toMatchObject({ type: "rejected" });
  });
});
