// Go package search on pkg.go.dev; first choice for `code` queries about the Go language.
// Docs read 2026-11-29: https://pkg.go.dev/v1/api (routes, `/v1/search?q&limit`, 45 requests a second per IP block,
// 429 beyond, errors as JSON with a `message`) and https://go.dev/blog/pkgsite-api (2026-05-21), which put the routes
// under `/v1beta`: the adapter asks `/v1/search` and falls back to `/v1beta/search` on a 404.
// Response: {items: [{packagePath, modulePath, version, synopsis, importedByCounts: {packages, modules}}], nextPageToken}.
import type { Backend, Outcome, SearchRequest } from "../outcome.ts";
import { goCue } from "../query/fit.ts";
import { makeHits, objectsIn, truncate, type RawHit } from "./hit.ts";
import { fetchReply, parseJsonBody, warmConnection, type RawReply } from "./http.ts";
import { classifyHttp } from "./mcp.ts";

const ORIGIN = "https://pkg.go.dev";
const MAX_QUERY_CHARS = 400;

type Route = "v1" | "v1beta";

export function pkgGoUrl(req: SearchRequest, route: Route = "v1"): string {
  const params = new URLSearchParams({ q: truncate(req.query, MAX_QUERY_CHARS), limit: String(Math.min(req.maxResults * 2, 100)) });
  return `${ORIGIN}/${route}/search?${params}`;
}

function countOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parsePkgGoResults(value: unknown, limit: number): RawHit[] | null {
  const body = value as { items?: unknown; total?: unknown } | null;
  // Recorded 2026-12-08: a query nothing matches is answered `{"items": null, "total": 0}`.
  if (body?.items === null && body.total === 0) return [];
  const items = body?.items;
  if (!Array.isArray(items)) return null;
  const out: RawHit[] = [];
  for (const item of objectsIn(items)) {
    const path = item.packagePath;
    if (typeof path !== "string" || path === "" || /\s/.test(path)) continue;
    const synopsis = typeof item.synopsis === "string" ? item.synopsis.replace(/\s+/g, " ").trim() : "";
    const module = typeof item.modulePath === "string" && item.modulePath !== "" ? item.modulePath : null;
    const version = typeof item.version === "string" && item.version !== "" ? item.version : null;
    const imports = countOf((item.importedByCounts as { packages?: unknown } | null | undefined)?.packages);
    const where = module === null ? "" : `Module ${module}${version === null ? "" : `@${version}`}`;
    const used = imports === null ? "" : `imported by ${imports} ${imports === 1 ? "package" : "packages"}`;
    const facts = [where, used].filter((part) => part !== "").join(", ");
    out.push({
      title: path,
      url: `${ORIGIN}/${path}`,
      snippet: [synopsis === "" || /[.!?]$/.test(synopsis) ? synopsis : `${synopsis}.`, facts === "" ? "" : `${facts}.`].filter((part) => part !== "").join(" "),
      date: null,
    });
    if (out.length >= limit * 2) break;
  }
  return out;
}

export function createPkgGo(fetchImpl: typeof fetch = fetch): Backend {
  const get = (req: SearchRequest, route: Route, signal: AbortSignal) => fetchReply(pkgGoUrl(req, route), { fetchImpl, signal, headers: { accept: "application/json" } });
  return {
    id: "pkg-go",
    family: "pkg-go",
    specialties: ["code"],
    general: false,
    semanticOnly: false,
    quality: null,
    budget: { type: "unmetered" },
    costOf: () => 1,
    enabled: () => true,
    fit: (req) => goCue(req.query),
    warm: () => warmConnection(ORIGIN, fetchImpl),
    async search(req, signal): Promise<Outcome> {
      let reply = await get(req, "v1", signal);
      if (reply.type === "reply" && reply.status === 404) reply = await get(req, "v1beta", signal);
      if (reply.type !== "reply") return reply;
      return interpret(reply, req);
    },
  };
}

function interpret(reply: RawReply, req: SearchRequest): Outcome {
  if (reply.status < 200 || reply.status >= 300) return classifyHttp(reply);
  const body = parseJsonBody(reply.text);
  if (body.type !== "ok") return body;
  const raw = parsePkgGoResults(body.value, req.maxResults);
  if (raw === null) return { type: "failed", transient: true, detail: "unexpected result shape" };
  const hits = makeHits(raw, "pkg-go", req.maxResults, req.site);
  return hits.length === 0 ? { type: "empty" } : { type: "hits", hits };
}
