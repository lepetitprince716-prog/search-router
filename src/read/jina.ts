// Jina Reader: `GET https://r.jina.ai/<url>` returns the page as Markdown. First choice for `read`.
// Docs: https://jina.ai/reader (keyless use is limited to 20 requests a minute; over that it answers 429). An optional
// key (`Authorization: Bearer`, key page https://jina.ai/api-dashboard/key-manager, read 2026-11-29) raises that to 500 a minute.
// The body starts with header lines (`Title:`, `URL Source:`, `Published Time:`, sometimes
// `Warning:`), then `Markdown Content:` and the page text. Shape measured 2026-11-17.
import { fetchText, warmConnection } from "../backends/http.ts";
import type { ReadOutcome } from "../outcome.ts";
import type { Reader } from "./reader.ts";

const ENDPOINT = "https://r.jina.ai/";
const BODY_MARKER = "Markdown Content:";

export function parseJinaMarkdown(body: string, url: string): ReadOutcome {
  const marker = body.indexOf(BODY_MARKER);
  const header = marker >= 0 ? body.slice(0, marker) : "";
  const text = (marker >= 0 ? body.slice(marker + BODY_MARKER.length) : body).trim();
  const warning = /^Warning:\s*(.+)$/m.exec(header);
  if (warning !== null && /error|blocked|captcha|denied/i.test(warning[1]!)) {
    return { type: "rejected", detail: `reader warning: ${warning[1]!.trim().slice(0, 160)}` };
  }
  if (text === "") return { type: "rejected", detail: "page has no readable text" };
  const title = /^Title:[ \t]*(.*)$/m.exec(header)?.[1]?.trim() ?? "";
  return { type: "page", page: { url, title: title === "" ? null : title, text, backend: "jina" } };
}

/** `keyOf` returns the optional key from the key store; it is read on every call. */
export function createJinaReader(keyOf: () => string | undefined = () => undefined, fetchImpl: typeof fetch = fetch): Reader {
  return {
    id: "jina",
    budget: { type: "unmetered" },
    warm: () => warmConnection(ENDPOINT, fetchImpl),
    async read(url, signal): Promise<ReadOutcome> {
      const key = keyOf() ?? "";
      const reply = await fetchText(`${ENDPOINT}${url}`, {
        fetchImpl,
        signal,
        headers: { accept: "text/plain", ...(key === "" ? {} : { authorization: `Bearer ${key}` }) },
      });
      if (reply.type !== "ok") return reply;
      return parseJinaMarkdown(reply.text, url);
    },
  };
}
