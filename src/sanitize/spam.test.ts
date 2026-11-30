import { describe, expect, test } from "bun:test";
import { listedHost, SCRAPER_HOSTS, spamVerdict } from "./spam.ts";

function hit(url: string, title: string, snippet: string) {
  return { url, title, snippet };
}

describe("listedHost", () => {
  test("a listed host matches itself and its subdomains, www. and a trailing dot ignored, case-insensitively", () => {
    const list = new Set(["copyfarm.example"]);
    expect(listedHost("copyfarm.example", list)).toBe("copyfarm.example");
    expect(listedHost("WWW.CopyFarm.example.", list)).toBe("copyfarm.example");
    expect(listedHost("ja.copyfarm.example", list)).toBe("copyfarm.example");
    expect(listedHost("notcopyfarm.example", list)).toBeNull();
    expect(listedHost("example", list)).toBeNull();
  });

  test("SCRAPER_HOSTS holds bare host names only", () => {
    expect(SCRAPER_HOSTS.size).toBeGreaterThan(30);
    for (const host of SCRAPER_HOSTS) expect(host).toMatch(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/);
  });
});

describe("spamVerdict", () => {
  test("a hit from a listed copy farm is spam on that alone", () => {
    const verdict = spamVerdict(hit("https://ja.stackoom.com/question/abc", "How to parse JSON in Rust", "Use serde_json::from_str to parse."), "rust parse json");
    expect(verdict).toEqual({ spam: true, reasons: ["scraper-host:stackoom.com"] });
  });

  test("two spam terms the query does not ask for are enough", () => {
    const verdict = spamVerdict(hit("https://deals.example/x", "Photo editor cracked", "Keygen and free download, 100% working"), "photo editor");
    expect(verdict.spam).toBe(true);
    expect(verdict.reasons[0]).toStartWith("spam-terms:");
  });

  test("Chinese spam vocabulary counts the same way", () => {
    expect(spamVerdict(hit("https://x.example/", "某软件破解版", "附注册机和激活码，免费下载"), "某软件 教程").spam).toBe(true);
  });

  test("one spam term is only a weak sign", () => {
    const verdict = spamVerdict(hit("https://news.example/a", "Casino stocks fall", "Shares of a casino operator fell after earnings."), "stock market news");
    expect(verdict).toEqual({ spam: false, reasons: ["spam-term:casino"] });
  });

  test("terms the query asks for are not held against the hit", () => {
    const verdict = spamVerdict(hit("https://law.example/a", "Online casino regulation and sportsbook licensing", "How states license an online casino and a sportsbook."), "online casino regulation");
    expect(verdict).toEqual({ spam: false, reasons: [] });
  });

  test("keyword stuffing together with shouting is spam; either alone is not", () => {
    const stuffed = "pills pills pills best pills cheap pills order pills today great pills here";
    expect(spamVerdict(hit("https://a.example/", "Shop", stuffed), "vitamins").reasons).toEqual(["keyword-stuffing:pills"]);
    const both = spamVerdict(hit("https://a.example/", "BEST DEALS TODAY HUGE SAVINGS ORDER NOW LIMITED OFFER", stuffed.toUpperCase()), "vitamins");
    expect(both.spam).toBe(true);
    expect(both.reasons).toEqual(["keyword-stuffing:pills", "shouting"]);
  });

  test("a random-looking subdomain on a cheap TLD is a weak sign that combines with another", () => {
    const verdict = spamVerdict(hit("https://xk7q9zt4mw.promo.xyz/p", "Betting tips", "Daily betting tips for every match."), "football results");
    expect(verdict.spam).toBe(true);
    expect(verdict.reasons).toEqual(["spam-term:betting tips", "random-subdomain"]);
  });

  test("many emoji count as shouting", () => {
    const verdict = spamVerdict(hit("https://a.example/", "\u{1F525}\u{1F525}\u{1F525}\u{1F4B0}\u{1F4B0} win big", "Click now"), "weather");
    expect(verdict.reasons).toEqual(["shouting"]);
  });

  test("an ordinary documentation hit is clean, and an unparsable URL is not an error", () => {
    expect(spamVerdict(hit("https://docs.python.org/3/library/json.html", "json — JSON encoder and decoder", "Source code: Lib/json/__init__.py"), "python json")).toEqual({
      spam: false,
      reasons: [],
    });
    expect(spamVerdict(hit("not a url", "Title", "Snippet"), "q")).toEqual({ spam: false, reasons: [] });
  });

  test("a security article that names cracking tools is not spam on one term", () => {
    const verdict = spamVerdict(hit("https://sec.example/hashes", "How attackers crack weak password hashes", "Why salted, slow hashes resist offline attacks."), "password hashing");
    expect(verdict.spam).toBe(false);
  });
});
