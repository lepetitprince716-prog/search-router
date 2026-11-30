import type { Hit } from "../outcome.ts";

/** Key for URL de-duplication: ignores scheme, `www.`, trailing slash, fragment and `utm_*`. */
export function canonicalUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.replace(/\/+$/, "");
  const params = [...parsed.searchParams.entries()]
    .filter(([key]) => !key.toLowerCase().startsWith("utm_"))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .sort();
  const port = parsed.port === "" ? "" : `:${parsed.port}`;
  return `${host}${port}${path}${params.length > 0 ? `?${params.join("&")}` : ""}`;
}

/**
 * Round robin over the groups `keyOf` finds, so that every group is represented before a cut. Each group keeps
 * its own order; groups are ordered by their first hit.
 */
export function interleave(hits: readonly Hit[], keyOf: (hit: Hit) => string): Hit[] {
  const groups = new Map<string, Hit[]>();
  for (const hit of hits) {
    const key = keyOf(hit);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [hit]);
    else group.push(hit);
  }
  const lists = [...groups.values()];
  const out: Hit[] = [];
  for (let round = 0; out.length < hits.length; round++) {
    for (const list of lists) if (round < list.length) out.push(list[round]!);
  }
  return out;
}

/**
 * Hits in arrival order, de-duplicated by URL. A hit dated before `after` is dropped; a hit with no
 * date stays, since the backend could not say. At most `max` are returned.
 */
export function mergeHits(arrivals: readonly Hit[], after: string | null, max: number): Hit[] {
  const seen = new Set<string>();
  const merged: Hit[] = [];
  for (const hit of arrivals) {
    if (after !== null && hit.date !== null && hit.date < after) continue;
    const key = canonicalUrl(hit.url);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(hit);
    if (merged.length >= max) break;
  }
  return merged;
}
