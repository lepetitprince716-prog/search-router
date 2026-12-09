import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isKeyName } from "../../keys/names.ts";
import { replay, type Fixture } from "./fixture.ts";
import { NOT_RECORDED, SUBJECTS } from "./subjects.ts";

const SRC = join(import.meta.dir, "..", "..");

/** Every `src/<feature>/fixtures/<subject>/<case>.json`. */
function fixtureFiles(): { path: string; subject: string; name: string }[] {
  const out: { path: string; subject: string; name: string }[] = [];
  for (const feature of readdirSync(SRC, { withFileTypes: true })) {
    if (!feature.isDirectory()) continue;
    const root = join(SRC, feature.name, "fixtures");
    let subjects: string[];
    try {
      subjects = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      continue;
    }
    for (const subject of subjects) {
      for (const file of readdirSync(join(root, subject))) {
        if (file.endsWith(".json")) out.push({ path: join(root, subject, file), subject, name: file.slice(0, -".json".length) });
      }
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Documented key prefixes (SPEC "Keys") and credentials in headers: none may survive into a fixture. */
const KEY_SHAPES = [
  /AIza[0-9A-Za-z_-]{20,}/,
  /sk-or-v1-[0-9a-f]{16,}/,
  /tvly-[0-9A-Za-z-]{16,}/,
  /github_pat_[0-9A-Za-z_]{20,}/,
  /gh[pousr]_[0-9A-Za-z]{30,}/,
  /ctx7sk-[0-9A-Za-z-]{16,}/,
  /jina_[0-9A-Za-z]{20,}/,
  /bce-v3\/[0-9A-Za-z-]{10,}/,
  /Bearer (?!\[key\])[0-9A-Za-z._~+\/-]{12,}/,
];
const CREDENTIAL_HEADERS = new Set(["authorization", "x-api-key", "x-goog-api-key", "cookie", "proxy-authorization"]);
const PRIVATE_HOST = /^(localhost|.*\.(local|lan|internal|home\.arpa|localhost)|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|127\.\d+\.\d+\.\d+)$/i;

const files = fixtureFiles();

describe("fixture files", () => {
  test("there are fixtures to check", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  test.each(files.map((f) => [`${f.subject}/${f.name}`, f] as const))("%s is well formed and holds no credential or private host", (_label, file) => {
    const text = readFileSync(file.path, "utf8");
    const fixture = JSON.parse(text) as Fixture;
    expect(fixture.subject).toBe(file.subject);
    expect(fixture.case).toBe(file.name);
    expect(typeof fixture.input).toBe("string");
    expect(fixture.input.length).toBeGreaterThan(0);
    expect(fixture.keys.every(isKeyName)).toBe(true);
    expect(typeof fixture.observed.type).toBe("string");
    if (fixture.provenance === "recorded") {
      expect(fixture.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Date.parse(`${fixture.recordedAt}T00:00:00Z`)).toBeLessThanOrEqual(Date.now());
    } else {
      expect(fixture.provenance).toBe("guessed");
      expect(fixture.basis.length).toBeGreaterThan(10);
    }
    expect(fixture.exchanges.length).toBeGreaterThan(0);
    for (const { request, response } of fixture.exchanges) {
      const url = new URL(request.url);
      expect(url.protocol).toBe("https:");
      expect(PRIVATE_HOST.test(url.hostname)).toBe(false);
      for (const name of Object.keys(request.headers ?? {})) expect(CREDENTIAL_HEADERS.has(name.toLowerCase())).toBe(false);
      expect(Number.isInteger(response.status) && response.status >= 100 && response.status <= 599).toBe(true);
      expect("json" in response.body !== "text" in response.body).toBe(true);
    }
    for (const shape of KEY_SHAPES) expect(shape.test(text)).toBe(false);
  });
});

describe("replaying a fixture through its adapter gives what was observed when it was recorded", () => {
  const replayable = files
    .map((f) => ({ ...f, fixture: JSON.parse(readFileSync(f.path, "utf8")) as Fixture }))
    .filter((f) => SUBJECTS[f.subject] !== undefined);

  test("every fixture belongs to a subject, or to one that is never recorded", () => {
    for (const f of files) expect(SUBJECTS[f.subject] !== undefined || NOT_RECORDED[f.subject] !== undefined).toBe(true);
  });

  test.each(replayable.map((f) => [`${f.subject}/${f.name}`, f] as const))("%s", async (_label, { subject, fixture }) => {
    const { fetchImpl, calls } = replay(fixture);
    const standIn = (name: string) => (fixture.keys.includes(name) ? "stand-in-key-0123456789" : undefined);
    const observed = await SUBJECTS[subject]!.run(fetchImpl, standIn, fixture.input, AbortSignal.timeout(5000));
    expect(observed).toEqual(fixture.observed);
    expect(calls.length).toBe(fixture.exchanges.length);
  });
});
