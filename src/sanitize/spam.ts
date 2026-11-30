export interface SpamVerdict {
  spam: boolean;
  reasons: string[];
}

const SO_LIST = "uBlacklist list arosh/ublacklist-stackoverflow-translation";
const GH_LIST = "uBlacklist list arosh/ublacklist-github-translation";

// Sites that republish other sites' questions, issues or READMEs, often machine-translated. Checked 2026-11-29 against
// the two community filter lists named per entry; only hosts whose whole site is copied content are taken.
const SCRAPER_SOURCES: readonly (readonly [host: string, source: string])[] = [
  ["stackoom.com", SO_LIST],
  ["newbedev.com", SO_LIST],
  ["itectec.com", SO_LIST],
  ["itecnote.com", SO_LIST],
  ["exchangetuts.com", SO_LIST],
  ["codegrepr.com", SO_LIST],
  ["coder.work", SO_LIST],
  ["coderoad.ru", SO_LIST],
  ["code-examples.net", SO_LIST],
  ["overcoder.net", SO_LIST],
  ["living-sun.com", SO_LIST],
  ["kzen.dev", SO_LIST],
  ["answer-id.com", SO_LIST],
  ["de-vraag.com", SO_LIST],
  ["qastack.ru", SO_LIST],
  ["qastack.jp", SO_LIST],
  ["qastack.cn", SO_LIST],
  ["qastack.com.br", SO_LIST],
  ["qastack.fr", SO_LIST],
  ["qa-stack.pl", SO_LIST],
  ["it-swarm-ja.com", SO_LIST],
  ["it-swarm-fr.com", SO_LIST],
  ["web-dev-qa-db-fr.com", SO_LIST],
  ["web-dev-qa-db-ja.com", SO_LIST],
  ["webdevdesigner.com", SO_LIST],
  ["generacodice.com", SO_LIST],
  ["voidcc.com", SO_LIST],
  ["copyprogramming.com", SO_LIST],
  ["9to5answer.com", SO_LIST],
  ["javaer101.com", SO_LIST],
  ["syntaxfix.com", SO_LIST],
  ["solveforum.com", SO_LIST],
  ["bleepcoder.com", GH_LIST],
  ["githubhelp.com", GH_LIST],
  ["githubmemory.com", GH_LIST],
  ["gitmemory.com", GH_LIST],
  ["gitmemory.cn", GH_LIST],
  ["giters.com", GH_LIST],
  ["githubhot.com", GH_LIST],
  ["gitanswer.com", GH_LIST],
  ["issueantenna.com", GH_LIST],
  ["codesti.com", GH_LIST],
];

/** Copy farms of Stack Overflow, GitHub issues and READMEs; a host matches itself and its subdomains, `www.` ignored. */
export const SCRAPER_HOSTS: ReadonlySet<string> = new Set(SCRAPER_SOURCES.map(([host]) => host));

/** The listed host `host` belongs to, or null. */
export function listedHost(host: string, list: ReadonlySet<string>): string | null {
  let name = host.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
  while (name.includes(".")) {
    if (list.has(name)) return name;
    name = name.slice(name.indexOf(".") + 1);
  }
  return null;
}

// Terms that, in a hit about something else, mark warez, gambling, pill-selling and engagement- or link-selling pages.
const SPAM_TERMS =
  /\b(?:cracked|crack|keygen|serial\s+keys?|activation\s+keys?|nulled|warez|free\s+download|full\s+version\s+free|100%\s*working|mod\s+apk|apk\s+mod|hack\s+tool|no\s+survey|buy\s+(?:followers|likes|views|subscribers|reviews)|online\s+casino|casino|sportsbook|betting\s+tips|free\s+robux|free\s+v-?bucks|free\s+gift\s+cards?|replica\s+watches|cheap\s+essays?|essay\s+writing\s+service|payday\s+loans?|make\s+money\s+fast|online\s+pharmacy|no\s+prescription(?:\s+needed)?|diet\s+pills|weight\s+loss\s+pills|backlinks?\s+(?:package|service)|buy\s+backlinks)\b|破解版|注册机|激活码|免费下载|百分百有效|博彩|赌场|代刷|刷粉/gi;
const ANY_SPAM_TERM = new RegExp(SPAM_TERMS.source, "i");
const CHEAP_TLDS = new Set(["xyz", "top", "club", "online", "site", "icu", "buzz", "shop", "live", "monster", "cyou", "cfd", "sbs", "rest", "bond", "click", "link", "work", "fun", "space", "website", "pw", "tk", "ml", "ga", "cf", "gq"]);
const STOPWORDS = new Set(
  "the and for are but not you all any can her was one our out has have had his how its may new now old see two way who did get him let say she too use that with this from they will your what when which their there been more into than then them these some would other about also only just over such like".split(" "),
);
const NOT_EMOJI = new Set(["©", "®", "™", "‼", "↔", "↕", "↩", "↪", "▪", "▫", "◻", "◼"]);

function stuffedWord(snippet: string): string | null {
  const words = snippet.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  if (words.length === 0 || words.length > 80) return null;
  const counts = new Map<string, number>();
  for (const word of words) if (!STOPWORDS.has(word) && !/^\d+$/.test(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  for (const [word, count] of counts) if (count >= 5 && count / words.length >= 0.15) return word;
  return null;
}

function shouting(text: string): boolean {
  let emoji = 0;
  for (const m of text.matchAll(/\p{Extended_Pictographic}/gu)) if (!NOT_EMOJI.has(m[0])) emoji += 1;
  if (emoji >= 5) return true;
  const words = text.match(/\p{L}{3,}/gu) ?? [];
  const caps = words.filter((w) => w.length >= 4 && w === w.toUpperCase() && w !== w.toLowerCase()).length;
  return words.length >= 8 && caps >= 6 && caps / words.length >= 0.5;
}

function randomSubdomain(host: string): boolean {
  const labels = host.toLowerCase().replace(/^www\./, "").split(".");
  const tld = labels[labels.length - 1] ?? "";
  if (labels.length < 3 || !CHEAP_TLDS.has(tld)) return false;
  const sub = labels[0] ?? "";
  if (sub.length < 10) return false;
  const letters = sub.replace(/[^a-z]/g, "");
  const digits = sub.replace(/[^0-9]/g, "").length;
  const vowels = letters.replace(/[^aeiou]/g, "").length;
  return (digits >= 3 && letters.length >= 3) || /[bcdfghjklmnpqrstvwxz]{5,}/.test(letters) || (letters.length > 0 && vowels / letters.length < 0.2);
}

/**
 * Whether a hit is SEO spam, a content farm or a scraper copy. Conservative: a listed copy farm or two spam terms the
 * query does not ask for are enough on their own; keyword stuffing, shouting and a random subdomain on a cheap TLD
 * count only two together.
 */
export function spamVerdict(hit: { title: string; url: string; snippet: string }, query: string): SpamVerdict {
  const strong: string[] = [];
  const weak: string[] = [];
  let host = "";
  try {
    host = new URL(hit.url).hostname;
  } catch {
    host = "";
  }
  const scraper = host === "" ? null : listedHost(host, SCRAPER_HOSTS);
  if (scraper !== null) strong.push(`scraper-host:${scraper}`);

  if (!ANY_SPAM_TERM.test(query)) {
    const text = `${hit.title} ${hit.snippet} ${hit.url}`;
    const terms = new Set([...text.matchAll(SPAM_TERMS)].map((m) => m[0].toLowerCase().replace(/\s+/g, " ")));
    if (terms.size >= 2) strong.push(`spam-terms:${[...terms].slice(0, 3).join(",")}`);
    else if (terms.size === 1) weak.push(`spam-term:${[...terms][0]}`);
  }
  const stuffed = stuffedWord(hit.snippet);
  if (stuffed !== null) weak.push(`keyword-stuffing:${stuffed}`);
  if (shouting(`${hit.title} ${hit.snippet}`)) weak.push("shouting");
  if (host !== "" && randomSubdomain(host)) weak.push("random-subdomain");

  const reasons = [...strong, ...weak];
  return { spam: strong.length > 0 || weak.length >= 2, reasons };
}
