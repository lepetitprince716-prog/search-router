// Recognises a pasted key by a documented prefix (SPEC "Keys"). Nothing here returns or prints the value.
import { CATALOG } from "./catalog.ts";
import type { KeyName } from "./names.ts";

export type Detected = { ok: true; name: KeyName } | { ok: false; reason: "unknown" | "ambiguous" };

export function detectKeyName(value: string): Detected {
  const text = value.trim();
  const names = new Set(CATALOG.filter((entry) => entry.prefix?.test(text) === true).map((entry) => entry.key));
  if (names.size === 1) return { ok: true, name: [...names][0]! };
  return { ok: false, reason: names.size === 0 ? "unknown" : "ambiguous" };
}

export function detectionError(reason: "unknown" | "ambiguous"): string {
  return reason === "unknown"
    ? "cannot tell which provider this key belongs to from its prefix; save it with its name"
    : "this key's prefix fits more than one provider; save it with its name";
}
