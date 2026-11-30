// Tests must not reach the network: a unit test that forgets its fetch stub would otherwise send a real request,
// and only fail when the line is slow. The guard fails it at once instead. The refusal is also recorded, because
// code under test may swallow the error (a warm-up ignores a failed request); the preload fails the run from the record.
//
// Covered: the global `fetch` and its `preconnect`. A request to another host is refused before it is sent. A request to
// this machine goes to the real fetch, redirects included, and the address the response finally came from is judged
// afterwards: if it is not this machine the run fails, also when the test never waited for the request, because the
// preload waits (up to SETTLE_LIMIT_MS) for every request the guard let through before it reads the record, and a
// request that is still running after that fails the run too. A `proxy` option in the arguments is refused, since the
// request would go to the proxy and not to the address the guard judged; the preload puts the loopback names into
// NO_PROXY and no_proxy, so a proxy in the environment does not take requests to this machine either.
// Not covered: a redirect that leaves this machine is detected, not prevented (the request has been sent when the
// response arrives); one that leaves and comes back, or whose connection fails, leaves no trace in the response; a
// proxy that is configured outside the process environment and the arguments; the fetch that the Bun namespace exposes
// as a read-only property (see no-guard-bypass.test.ts, a best-effort source scan), `node:http`, `node:net`,
// WebSocket, and child processes.

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const NETWORK_FORBIDDEN =
  "Real network requests are forbidden in tests: pass a fetch stub (see src/backends/stub.ts).";

/** The record is process-wide: a request still in flight from an earlier test, or one made in a hook, is reported under whichever test or check reads it next. */
export const RECORD_NOTE =
  "The record is process-wide: a request left running by an earlier test, or made in a hook, can show up under a later test or at the end of the run.";

/**
 * How long the end of the run waits for requests the guard let through. A redirect is only seen when the response
 * arrives, so a request nobody awaited may still reveal one after the last test has ended. A request to this machine
 * that is slower than this has no business in a unit test (the unit tests stub their transport, and local test
 * servers answer in milliseconds); 5 s is the default time limit of a single test.
 */
export const SETTLE_LIMIT_MS = 5000;

const refused: string[] = [];
const inFlight = new Set<Promise<unknown>>();

/** The requests refused since the last call, as text; empties the record. */
export function takeRefused(): string[] {
  return refused.splice(0);
}

function urlOf(input: string | URL | Request): URL | null {
  try {
    return new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  } catch {
    return null;
  }
}

const isLocal = (url: URL | null): url is URL => url !== null && LOCAL_HOSTS.has(url.hostname);

/** Whether anything but "no proxy" was asked for: the request would not go to the address that was judged. */
const hasProxy = (init: BunFetchRequestInit | undefined): boolean => init?.proxy !== undefined && init.proxy !== false;

function refuse(target: string): Error {
  refused.push(target);
  return new Error(`${NETWORK_FORBIDDEN} Blocked: ${target}`);
}

const targetOf = (url: URL | null, input: string | URL | Request): string => url?.origin ?? String(input);

const noop = () => {};

function reachedAfterRedirect(finalAddress: string, requested: URL): Error {
  const target = finalAddress === "" ? "(no address)" : (urlOf(finalAddress)?.origin ?? finalAddress);
  refused.push(`${target} (redirect from ${requested.origin})`);
  return new Error(`${NETWORK_FORBIDDEN} The request to ${requested.origin} was redirected to ${target}, which was reached before this check could stop it.`);
}

/**
 * The loopback names every proxy-exemption list must carry. The bracketed form is not redundant: under Bun 1.4.2 on
 * Linux `::1` does not exempt `http://[::1]`, which is matched by its bracketed host.
 */
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1", "[::1]"];

/**
 * The union of the entries of every list in `existing` (the spellings of one variable that a process may read), with
 * the loopback names added, as one value, so that a request to this machine does not go through a proxy and whichever
 * spelling a reader picks holds the same entries. Entries are compared without regard to case; the first spelling stays.
 */
export function withLoopbackNoProxy(...existing: Array<string | undefined>): string {
  const seen = new Set<string>();
  const entries: string[] = [];
  const candidates = [...existing.flatMap((list) => (list ?? "").split(",")), ...LOOPBACK_NO_PROXY];
  for (const candidate of candidates) {
    const entry = candidate.trim();
    if (entry === "" || seen.has(entry.toLowerCase())) continue;
    seen.add(entry.toLowerCase());
    entries.push(entry);
  }
  return entries.join(",");
}

/**
 * Waits until every request the guard let through has finished, for at most `limitMs` (a request that fails counts as
 * finished). Returns how many are still running. Requests that start while waiting are waited for too.
 */
export async function settleInFlight(limitMs: number = SETTLE_LIMIT_MS): Promise<number> {
  const deadline = Date.now() + limitMs;
  while (inFlight.size > 0) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<void>((resolve) => void (timer = setTimeout(resolve, left)));
    await Promise.race([Promise.allSettled([...inFlight]), expired]);
    clearTimeout(timer);
  }
  return inFlight.size;
}

/**
 * Wraps `real`. The caller's arguments, `redirect` included, reach the real fetch untouched, except that a `proxy` is
 * refused; the response is rejected (and recorded) when its final address is not this machine. An empty or unparsable
 * final address counts as not local.
 */
export function guardFetch(real: typeof fetch): typeof fetch {
  const send = async (input: string | URL | Request, init: BunFetchRequestInit | undefined, url: URL) => {
    const response = await real(input, init);
    if (!isLocal(urlOf(response.url))) {
      void response.body?.cancel();
      throw reachedAfterRedirect(response.url, url);
    }
    return response;
  };

  const guarded = ((input: string | URL | Request, init?: BunFetchRequestInit) => {
    const url = urlOf(input);
    if (!isLocal(url)) return Promise.reject(refuse(targetOf(url, input)));
    if (hasProxy(init)) return Promise.reject(refuse(`${url.origin} (with a proxy option)`));
    const request = send(input, init, url);
    const tracked = request.then(noop, noop).finally(() => inFlight.delete(tracked));
    inFlight.add(tracked);
    return request;
  }) as typeof fetch;

  const preconnect = (input: string | URL) => {
    const url = urlOf(input);
    if (!isLocal(url)) throw refuse(targetOf(url, input));
    real.preconnect(String(input));
  };
  return Object.assign(guarded, { preconnect });
}
