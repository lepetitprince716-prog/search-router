import { describe, expect, test } from "bun:test";
import { CATALOG } from "../keys/catalog.ts";
import { escapeHtml, monogram, renderCallbackPage, renderPage } from "./page.ts";
import { TOKEN_HEADER } from "./server.ts";

const PAGE = renderPage("test-nonce");
const scriptOf = (html: string): string => /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
const styleOf = (html: string): string => /<style nonce="[^"]+">([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";

describe("the onboarding page", () => {
  test("lists every provider under its group: search, page reading, decision", () => {
    const search = PAGE.indexOf("<h2>Search</h2>");
    const read = PAGE.indexOf("<h2>Page reading</h2>");
    const decision = PAGE.indexOf("<h2>Decision</h2>");
    expect(search).toBeGreaterThan(0);
    expect(read).toBeGreaterThan(search);
    expect(decision).toBeGreaterThan(read);
    const bounds = { search: [search, read], read: [read, decision], decision: [decision, PAGE.length] } as const;
    for (const entry of CATALOG) {
      const at = PAGE.indexOf(`data-id="${entry.id}"`);
      const [from, to] = bounds[entry.role];
      expect(at).toBeGreaterThan(from);
      expect(at).toBeLessThan(to);
      expect(PAGE).toContain(escapeHtml(entry.adds));
      expect(PAGE).toContain(escapeHtml(entry.freeTier));
    }
  });

  test("each row has Save, Remove and Test; only OpenRouter has Sign in", () => {
    const rows = PAGE.split('<li class="row"').slice(1);
    expect(rows.length).toBe(CATALOG.length);
    for (const [i, row] of rows.entries()) {
      for (const action of ["edit", "save", "cancel", "remove", "test"]) expect(row).toContain(`data-action="${action}"`);
      expect(row.includes('data-action="sign-in"')).toBe(CATALOG[i]!.signIn === "openrouter");
    }
  });

  test("a row shows no action until the key state is known, and keeps its key field folded away", () => {
    const rows = PAGE.split('<li class="row"').slice(1);
    for (const row of rows) {
      expect(row).toContain('data-state="loading"');
      for (const action of ["edit", "test", "remove", "sign-in"]) {
        const button = new RegExp(`<button[^>]*data-action="${action}"[^>]*>`).exec(row)?.[0];
        if (button !== undefined) expect(button).toContain(" hidden");
      }
      const panel = /<div class="panel">([\s\S]*?)<p class="message"/.exec(row)?.[1] ?? "";
      expect(panel).toContain('type="password"');
      expect(panel).toContain("Free tier: ");
      expect(panel).toContain('target="_blank"');
    }
    // A panel unfolds only with its row's "open" class, which the script adds on Add key.
    expect(PAGE).not.toContain('class="row open"');
    expect(styleOf(PAGE)).toMatch(/\.panel \{[^}]*visibility: hidden/);
  });

  test("every provider has its own two-character tile", () => {
    const tiles = CATALOG.map((entry) => monogram(entry.label));
    for (const tile of tiles) expect(tile).toMatch(/^[A-Z0-9][A-Za-z0-9]$/);
    expect(new Set(tiles).size).toBe(CATALOG.length);
    expect([monogram("Exa"), monogram("TinyFish"), monogram("Context7"), monogram("Stack Exchange"), monogram("Gemini Decision 1")]).toEqual(["Ex", "TF", "C7", "SE", "GD"]);
  });

  test("every paste field is a password field without autocomplete or spell checking", () => {
    const inputs = PAGE.match(/<input[^>]*>/g) ?? [];
    expect(inputs.length).toBe(CATALOG.length + 1);
    for (const input of inputs) {
      expect(input).toContain('type="password"');
      expect(input).toContain('autocomplete="off"');
      expect(input).toContain('spellcheck="false"');
    }
  });

  test("loads nothing from outside; every address is a key page link opened with noopener noreferrer", () => {
    for (const pattern of [/\ssrc\s*=/i, /srcset/i, /<link\b/i, /<img\b/i, /<iframe\b/i, /<object\b/i, /<embed\b/i, /url\(/i, /@import/i, /<form\b/i]) {
      expect(PAGE).not.toMatch(pattern);
    }
    const anchors = PAGE.match(/<a\b[^>]*>/g) ?? [];
    expect(anchors.length).toBe(CATALOG.length);
    for (const anchor of anchors) {
      expect(anchor).toContain('target="_blank"');
      expect(anchor).toContain('rel="noopener noreferrer"');
    }
    const linked = anchors.map((a) => /href="([^"]+)"/.exec(a)?.[1]);
    expect(linked).toEqual(CATALOG.map((e) => escapeHtml(e.keyPage)));
    const addresses: string[] = [...(PAGE.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi) ?? [])];
    expect(addresses.sort()).toEqual(CATALOG.map((e) => escapeHtml(e.keyPage)).sort());
  });

  test("the script takes the token from the fragment, clears it from the address, and sends it as the header", () => {
    const script = scriptOf(PAGE);
    const read = script.indexOf("location.hash");
    const cleared = script.indexOf("history.replaceState(");
    expect(read).toBeGreaterThan(-1);
    expect(cleared).toBeGreaterThan(read);
    expect(cleared).toBeLessThan(script.indexOf("fetch("));
    expect(script).toContain(`"${TOKEN_HEADER}": token`);
    expect(script).not.toMatch(/localStorage|sessionStorage|document\.cookie|console\./);
    expect(() => new Function(script)).not.toThrow();
  });

  test("the style keeps to one font stack, one accent, and light and dark themes", () => {
    const style = styleOf(PAGE);
    expect(style).toContain("prefers-color-scheme: dark");
    expect(style).toContain("color-scheme: light dark");
    expect(style.match(/system-ui/g)?.length).toBe(1);
    expect(style).not.toMatch(/font-family/);
    expect(style.match(/--accent:/g)?.length).toBe(2);
    // Seven colours a theme, each a variable: no rule names a colour of its own.
    const colours = style.match(/#[0-9a-f]{3,8}\b/gi) ?? [];
    expect(colours.length).toBe(14);
    expect(style.match(/--[a-z]+: #[0-9a-f]{3,8}\b/gi)?.length).toBe(colours.length);
    for (const banned of [/italic/i, /letter-spacing/i, /Instrument Serif/i, /opacity/i, /rgba?\(/i, /hsla?\(/i, /box-shadow/i, /<hr/i]) {
      expect(style).not.toMatch(banned);
    }
    expect(PAGE).not.toMatch(/<hr|<em>|<i>/i);
  });

  test("escapes catalog text", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });
});

describe("the sign-in callback page", () => {
  test("success names the key and runs no script", () => {
    const page = renderCallbackPage("n", { ok: true, note: "" });
    expect(page).toContain("OPENROUTER_API_KEY");
    expect(page).toContain("You can close this tab.");
    expect(page).not.toContain("<script");
    expect(page).toContain('<style nonce="n">');
  });

  test("failure shows the escaped reason", () => {
    const page = renderCallbackPage("n", { ok: false, error: "OpenRouter <refused> the code." });
    expect(page).toContain("OpenRouter &lt;refused&gt; the code.");
    expect(page).not.toContain("<script");
  });
});
