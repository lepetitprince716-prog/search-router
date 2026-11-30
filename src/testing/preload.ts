import { afterAll, afterEach } from "bun:test";
import { guardFetch, NETWORK_FORBIDDEN, RECORD_NOTE, SETTLE_LIMIT_MS, settleInFlight, takeRefused, withLoopbackNoProxy } from "./network-guard.ts";

globalThis.fetch = guardFetch(globalThis.fetch);

// A proxy in the environment would carry a request to this machine somewhere else, past the guard's judgement of the
// address. Assigned, never deleted: deleting an environment variable has no effect on Linux under Bun 1.4.2.
// Both spellings get the same value, made of what either held: a reader of one spelling must not lose the entries of the other.
const noProxy = withLoopbackNoProxy(process.env.NO_PROXY, process.env.no_proxy);
process.env.NO_PROXY = noProxy;
process.env.no_proxy = noProxy;

afterEach(() => {
  const refused = takeRefused();
  if (refused.length > 0) throw new Error(`${NETWORK_FORBIDDEN} Blocked during this test: ${refused.join(", ")}. ${RECORD_NOTE}`);
});

// Runs once, after the last test of the whole run: a request made by the last test after its body ended, or by an
// afterAll hook, has no later afterEach to report it. Requests nobody awaited are given time to finish first, because
// a redirect away from this machine is only recorded when the response arrives.
// The hook's own time limit (5 s by default) must be longer than the wait, or bun reports the timeout and not why.
afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  const unfinished = await settleInFlight();
  const refused = takeRefused();
  const problems: string[] = [];
  if (refused.length > 0) {
    problems.push(`Blocked after the last test finished (late callback of the last test, or an afterAll hook): ${refused.join(", ")}. ${RECORD_NOTE}`);
  }
  if (unfinished > 0) {
    problems.push(`${unfinished} request(s) were still running when the run ended (waited ${SETTLE_LIMIT_MS} ms): a test must finish or abort the requests it starts, and one that was redirected away from this machine could not be judged.`);
  }
  if (problems.length > 0) throw new Error(`${NETWORK_FORBIDDEN} ${problems.join(" ")}`);
}, SETTLE_LIMIT_MS + 5000);
