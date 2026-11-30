// Stub `fetch` for tests: records each request and answers from a function. No network.

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

export function stubFetch(answer: (request: RecordedRequest) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: RecordedRequest[];
} {
  const calls: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const raw = typeof init?.body === "string" ? init.body : undefined;
    let body: unknown = raw;
    if (raw !== undefined) {
      try {
        body = JSON.parse(raw);
      } catch {
        // keep the text
      }
    }
    const request: RecordedRequest = { url: String(input), method: init?.method ?? "GET", headers, body };
    calls.push(request);
    return answer(request);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

export function json(value: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(value), { headers: { "content-type": "application/json" }, ...init });
}
