// TinyFish Fetch: `POST https://api.fetch.tinyfish.ai` returns the page text. A third reader for `read`, enabled only
// with TINYFISH_API_KEY (from the key store).
// Docs: https://docs.tinyfish.ai/fetch-api and https://docs.tinyfish.ai/tinyfetch/reference (read 2026-11-17):
// header `X-API-Key`, body {urls[], format: "markdown"}; reply {results: [{url, final_url, title, description,
// language, format, text}], errors: []}. A URL that could not be fetched is reported in `errors[]` inside an
// HTTP 200 reply (codes such as `page_not_found`, `bot_blocked`, `timeout`): that is about the page, so `rejected`.
// Free at 150 URLs a minute and 1,000 a day. HTTP 402 means the day's allowance is used up: it rests the reader until
// the next 00:00 UTC. The shape of an `errors[]` entry is only echoed into `detail`.
// Status: exercised against the live API on 2026-11-17: one page read, and one missing page that came back `rejected`.
import { objectsIn } from "../backends/hit.ts";
import { fetchJson, warmConnection } from "../backends/http.ts";
import { tinyfishFailure } from "../backends/tinyfish.ts";
import type { ReadOutcome } from "../outcome.ts";
import type { Reader } from "./reader.ts";

const ENDPOINT = "https://api.fetch.tinyfish.ai";

export function parseTinyfishFetch(value: unknown, url: string): ReadOutcome {
  const { results, errors } = (value ?? {}) as { results?: unknown; errors?: unknown };
  if (!Array.isArray(results)) return { type: "failed", transient: true, detail: "unexpected result shape" };
  const first = objectsIn(results)[0];
  if (first === undefined) {
    const why = Array.isArray(errors) && errors.length > 0 ? JSON.stringify(errors[0]).slice(0, 160) : "no result";
    return { type: "rejected", detail: `fetch returned nothing: ${why}` };
  }
  const text = typeof first.text === "string" ? first.text.trim() : "";
  if (text === "") return { type: "rejected", detail: "page has no readable text" };
  const title = typeof first.title === "string" && first.title.trim() !== "" ? first.title.trim() : null;
  return { type: "page", page: { url, title, text, backend: "tinyfish-fetch" } };
}

/** `keyOf` returns the key from the key store; the value is only ever sent as the `X-API-Key` header. */
export function createTinyfishFetchReader(keyOf: () => string | undefined, fetchImpl: typeof fetch = fetch): Reader {
  return {
    id: "tinyfish-fetch",
    budget: { type: "daily", limit: 1000 },
    enabled: () => (keyOf() ?? "") !== "",
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async read(url, signal): Promise<ReadOutcome> {
      const key = keyOf() ?? "";
      if (key === "") return { type: "failed", transient: false, detail: "TINYFISH_API_KEY is not set" };
      const reply = await fetchJson(ENDPOINT, {
        fetchImpl,
        signal,
        method: "POST",
        headers: { "x-api-key": key },
        body: { urls: [url], format: "markdown" },
        quotaStatuses: [402],
      });
      if (reply.type !== "ok") return tinyfishFailure(reply);
      return parseTinyfishFetch(reply.value, url);
    },
  };
}
