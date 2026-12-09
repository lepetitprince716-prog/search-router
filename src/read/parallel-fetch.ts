// Parallel's `web_fetch` tool (same keyless MCP endpoint as the `parallel` search backend); the fallback for `read`.
// Docs: https://docs.parallel.ai (Search MCP). Call shape measured 2026-11-17: `tools/call` `web_fetch`
// {urls[], full_content, session_id} -> {results: [{url, title, publish_date, excerpts[], full_content}],
// errors: [], warnings: []}. The free limit is not published: budget `unknown`.
// With PARALLEL_API_KEY (from the key store) it calls the REST API instead: `POST https://api.parallel.ai/v1/extract`,
// header `x-api-key`, body {urls[], advanced_settings: {full_content: true}}; the reply has the same `results` and
// `errors` (docs: https://docs.parallel.ai/extract/extract-quickstart, read 2026-11-17). Budget `monthly`, 5,000,
// the same free credit as the search backend.
// Unverified: the shape of an `errors[]` entry; it is only echoed into `detail`. The REST path read one page from
// the live API on 2026-11-17; its error replies have not been seen.
import { objectsIn } from "../backends/hit.ts";
import { fetchJson, warmConnection } from "../backends/http.ts";
import { McpClient } from "../backends/mcp.ts";
import type { Budget, ReadOutcome } from "../outcome.ts";
import type { Reader } from "./reader.ts";

export const MCP_URL = "https://search.parallel.ai/mcp";
const REST_ENDPOINT = "https://api.parallel.ai/v1/extract";
const MONTHLY_REQUESTS = 5000;

export function parseParallelFetch(value: unknown, url: string): ReadOutcome {
  const { results, errors } = (value ?? {}) as { results?: unknown; errors?: unknown };
  if (!Array.isArray(results)) return { type: "failed", transient: true, detail: "unexpected result shape" };
  const first = objectsIn(results)[0];
  if (first === undefined) {
    const why = Array.isArray(errors) && errors.length > 0 ? JSON.stringify(errors[0]).slice(0, 160) : "no result";
    return { type: "rejected", detail: `fetch returned nothing: ${why}` };
  }
  const full = typeof first.full_content === "string" ? first.full_content.trim() : "";
  const excerpts = Array.isArray(first.excerpts) ? first.excerpts.filter((e) => typeof e === "string").join("\n\n").trim() : "";
  const text = full !== "" ? full : excerpts;
  if (text === "") return { type: "rejected", detail: "page has no readable text" };
  const title = typeof first.title === "string" && first.title.trim() !== "" ? first.title.trim() : null;
  return { type: "page", page: { url, title, text, backend: "parallel-fetch", ...(full === "" ? { excerpt: true as const } : {}) } };
}

/** `keyOf` returns the key from the key store; a key switches the reader to the REST API. */
export function createParallelFetchReader(
  keyOf: () => string | undefined = () => undefined,
  client: McpClient = new McpClient({ url: MCP_URL, session: true }),
  fetchImpl: typeof fetch = fetch,
): Reader {
  const sessionId = crypto.randomUUID();
  const keyed = (): boolean => (keyOf() ?? "") !== "";
  return {
    id: "parallel-fetch",
    get budget(): Budget {
      return keyed() ? { type: "monthly", limit: MONTHLY_REQUESTS } : { type: "unknown" };
    },
    get sharedWith(): readonly string[] {
      return keyed() ? ["parallel"] : [];
    },
    warm: () => (keyed() ? warmConnection(REST_ENDPOINT, fetchImpl) : client.warm()),
    async read(url, signal): Promise<ReadOutcome> {
      const key = keyOf() ?? "";
      const reply =
        key === ""
          ? await client.callTool("web_fetch", { urls: [url], full_content: true, session_id: sessionId }, signal)
          : await fetchJson(REST_ENDPOINT, {
              fetchImpl,
              signal,
              method: "POST",
              headers: { "x-api-key": key },
              body: { urls: [url], advanced_settings: { full_content: true } },
            });
      if (reply.type !== "ok") return reply;
      return parseParallelFetch(reply.value, url);
    },
  };
}
