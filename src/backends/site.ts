import type { RawHit } from "./hit.ts";

// The scholarly and forum APIs cannot restrict a search to a domain, so `site` is applied to what they return.

/** True when `site` is null, or the URL's host is `site` or a subdomain of it (ignoring `www.`). */
export function matchesSite(url: unknown, site: string | null): boolean {
  if (site === null) return true;
  if (typeof url !== "string") return false;
  const wanted = site.toLowerCase().replace(/^www\./, "");
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    return host === wanted || host.endsWith(`.${wanted}`);
  } catch {
    return false;
  }
}

export function onSite(raws: readonly RawHit[], site: string | null): RawHit[] {
  return raws.filter((raw) => matchesSite(raw.url, site));
}
