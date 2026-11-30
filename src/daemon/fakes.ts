// Test doubles for the background process. No network, no real home.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SearchRequest, SearchResponse } from "../outcome.ts";
import type { ReadResponse } from "../read/read.ts";
import type { AnswerOptions, Answerer } from "../runtime/runtime.ts";

export const SEARCH_RESPONSE: SearchResponse = {
  verdict: "answered",
  hits: [{ title: "A page", url: "https://a.example.com/", snippet: "about it", date: "2026-01-02", backend: "you" }],
  classification: { kind: "other", exact: false, recencyDays: null, chinese: false },
  coverage: { asked: [{ backend: "you", outcome: "hits", latencyMs: 12, hitCount: 1, hedged: false }], skipped: [{ backend: "exa", reason: "disabled" }] },
  warnings: ["snippet_only"],
  elapsedMs: 13,
};

export const READ_RESPONSE: ReadResponse = {
  verdict: "read",
  page: { url: "https://a.example.com/", title: "A page", text: "body text", backend: "jina", excerpt: false, truncated: false },
  asked: [{ backend: "jina", outcome: "page", latencyMs: 9 }],
  warnings: [],
  elapsedMs: 10,
};

export interface StubAnswerer extends Answerer {
  searched: SearchRequest[];
  read_: { url: string; maxChars: number | undefined }[];
  /** The options of every search and read, in call order. */
  options: AnswerOptions[];
}

export function stubAnswerer(over: Partial<Answerer> = {}): StubAnswerer {
  const stub: StubAnswerer = {
    searched: [],
    read_: [],
    options: [],
    async search(request, options = {}) {
      stub.searched.push(request);
      stub.options.push(options);
      return SEARCH_RESPONSE;
    },
    async read(url, maxChars, options = {}) {
      stub.read_.push({ url, maxChars });
      stub.options.push(options);
      return READ_RESPONSE;
    },
    ...over,
  };
  return stub;
}

export function tempHome(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "search-router-daemon-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
