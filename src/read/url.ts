function parseHttp(text: string): URL | null {
  try {
    const url = new URL(text.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** The trimmed text when it is an absolute http or https URL, else null. The one place that decides this. */
export function httpUrl(text: string): string | null {
  return parseHttp(text) === null ? null : text.trim();
}

export type UrlCheck = { ok: true; url: string } | { ok: false; reason: "not-http" | "credentials" | "private-host" };

/**
 * Whether a URL may be handed to a remote reader service. A literal check of the host the WHATWG parser produced: no
 * name is resolved. The accepted URL comes back in its serialized form, so a reader with another URL parser cannot see
 * a different host in it than this check did.
 */
export function checkReadUrl(text: string): UrlCheck {
  const url = parseHttp(text);
  if (url === null) return { ok: false, reason: "not-http" };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "credentials" };
  if (isPrivateHost(url.hostname)) return { ok: false, reason: "private-host" };
  return { ok: true, url: url.href };
}

// `.test`, `.example` and `.invalid` are reserved too, but nothing answers for them, so they stay allowed.
const PRIVATE_SUFFIXES = ["localhost", "local", "internal", "home.arpa", "lan"];

/** True for loopback, link-local, private, shared, multicast and reserved addresses and for names only a local network resolves. */
export function isPrivateHost(hostname: string): boolean {
  const host = canonicalHost(hostname);
  if (host === null) return true;
  if (host.startsWith("[")) {
    const words = ipv6Words(host.slice(1, -1));
    return words === null || privateIpv6(words);
  }
  const octets = ipv4Octets(host);
  if (octets !== null) return privateIpv4(octets);
  const name = host.replace(/\.+$/, "");
  if (!name.includes(".")) return true;
  return PRIVATE_SUFFIXES.some((suffix) => name === suffix || name.endsWith(`.${suffix}`));
}

// The same normalization `new URL()` applies (decimal, hex, octal and short IPv4 forms; IDNA; compressed IPv6), so a
// caller passing a raw host gets the answer the URL it came from would get. A host the parser refuses counts as private.
function canonicalHost(hostname: string): string | null {
  const raw = hostname.trim();
  if (raw === "" || /[\s/?#@\\]/.test(raw)) return null;
  const literal = raw.includes(":") && !raw.startsWith("[") ? `[${raw}]` : raw;
  try {
    return new URL(`http://${literal}/`).hostname;
  } catch {
    return null;
  }
}

function ipv4Octets(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part))) return null;
  const octets = parts.map(Number);
  return octets.every((n) => n <= 255) ? octets : null;
}

function privateIpv4([a = 0, b = 0, c = 0]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function ipv6Words(text: string): number[] | null {
  let head = text;
  let embedded: number[] | null = null;
  const lastColon = text.lastIndexOf(":");
  if (text.slice(lastColon + 1).includes(".")) {
    embedded = ipv4Octets(text.slice(lastColon + 1));
    if (embedded === null) return null;
    head = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = head.split("::");
  if (halves.length > 2) return null;
  const words = (part: string) => (part === "" ? [] : part.split(":").map((w) => (/^[0-9a-f]{1,4}$/i.test(w) ? parseInt(w, 16) : NaN)));
  const left = words(halves[0] ?? "");
  const right = halves.length === 2 ? words(halves[1] ?? "") : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...left, ...Array<number>(missing).fill(0), ...right];
  if (all.some(Number.isNaN)) return null;
  if (embedded !== null) {
    const [a = 0, b = 0, c = 0, d = 0] = embedded;
    all[6] = (a << 8) | b;
    all[7] = (c << 8) | d;
  }
  return all;
}

function embeddedIpv4(high: number, low: number): number[] {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff];
}

function privateIpv6(w: number[]): boolean {
  const [w0 = 0, w1 = 0, w2 = 0, w3 = 0, w4 = 0, w5 = 0, w6 = 0, w7 = 0] = w;
  if ((w0 & 0xfe00) === 0xfc00 || (w0 & 0xffc0) === 0xfe80 || (w0 & 0xffc0) === 0xfec0 || (w0 & 0xff00) === 0xff00) return true;
  const zeroTo4 = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0;
  // ::a.b.c.d (compatible, which also covers :: and ::1), ::ffff:a.b.c.d (mapped), ::ffff:0:a.b.c.d (translated).
  if (zeroTo4 && ((w4 === 0 && (w5 === 0 || w5 === 0xffff)) || (w4 === 0xffff && w5 === 0))) return privateIpv4(embeddedIpv4(w6, w7));
  if (w0 === 0x64 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) return privateIpv4(embeddedIpv4(w6, w7));
  if (w0 === 0x2002) return privateIpv4(embeddedIpv4(w1, w2));
  return false;
}
