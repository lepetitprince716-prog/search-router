// The onboarding page: static markup made from the catalog only. Key status reaches it through `/api/state`, which needs
// the token, so nothing here may depend on which keys are set.
import { CATALOG, type CatalogEntry, type ProviderRole } from "../keys/catalog.ts";

const GROUPS: readonly { role: ProviderRole; title: string }[] = [
  { role: "search", title: "Search" },
  { role: "read", title: "Page reading" },
  { role: "decision", title: "Decision" },
];

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

/** The two characters on a provider's tile: initials of a label of two words or more, else the capitals and digits of a camel-cased word, else its first two letters. */
export function monogram(label: string): string {
  const words = label.split(/\s+/).filter((w) => w !== "");
  if (words.length >= 2) return (words[0]!.charAt(0) + words[1]!.charAt(0)).toUpperCase();
  const capitals = label.match(/[A-Z0-9]/g) ?? [];
  if (capitals.length >= 2) return capitals[0]! + capitals[1]!;
  return label.charAt(0).toUpperCase() + label.charAt(1).toLowerCase();
}

// Spacing in steps of 4 px; type at 22, 15, 14 and 13 px; seven colours a theme, depth from fills alone. Buttons share
// one minimum width so the controls on the right line up from row to row.
const STYLE = `
:root { color-scheme: light dark; --bg: #f3f3f0; --card: #ffffff; --surface: #ebebe7; --fg: #18181b; --muted: #6b6b72; --accent: #0b63ce; --bad: #b42318; }
@media (prefers-color-scheme: dark) { :root { --bg: #0f0f11; --card: #1b1b1e; --surface: #2a2a2e; --fg: #ededf0; --muted: #9b9ba3; --accent: #5ea8ff; --bad: #ff7b72; } }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif; -webkit-font-smoothing: antialiased; }
p { margin: 0; }
a { color: var(--accent); text-underline-offset: 2px; }
h1 { font-size: 22px; line-height: 28px; font-weight: 700; margin: 0; }
h2 { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--muted); margin: 0 0 8px; }
h3 { font-size: 15px; line-height: 22px; font-weight: 600; margin: 0; }

.shell { max-width: 1240px; margin: 0 auto; padding: 56px 40px 80px; display: grid; grid-template-columns: 320px minmax(0, 1fr); gap: 56px; align-items: start; }
.side { position: sticky; top: 56px; }
.side > * + * { margin-top: 24px; }
.side > .notice:empty { margin-top: 0; }
.brand { display: flex; align-items: center; gap: 12px; }
.mark { flex: none; width: 36px; height: 36px; }
.mark rect { fill: var(--accent); }
.mark circle, .mark path { fill: none; stroke: var(--card); stroke-width: 2.5; stroke-linecap: round; }
.lead { color: var(--muted); }
.meter { display: grid; grid-template-columns: repeat(${CATALOG.length}, minmax(0, 1fr)); gap: 4px; }
.meter span { height: 6px; border-radius: 3px; background: var(--surface); transition: background-color 300ms ease; }
.meter span.on { background: var(--accent); }
.count { margin-top: 8px; font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }
.count:empty { margin-top: 0; }

.bar { display: flex; align-items: center; gap: 8px; height: 52px; padding: 0 6px 0 16px; background: var(--card); border-radius: 14px; }
.bar:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
.key-icon { flex: none; width: 18px; height: 18px; }
.key-icon circle, .key-icon path { fill: none; stroke: var(--muted); stroke-width: 1.75; stroke-linecap: round; }
.bar input { height: 40px; padding: 0; background: none; }
.bar input:focus-visible { outline: none; }
.hint { margin-top: 8px; font-size: 13px; color: var(--muted); }

input { flex: 1 1 auto; min-width: 0; height: 40px; padding: 0 12px; font: inherit; color: inherit; background: var(--surface); border: 0; border-radius: 10px; }
input::placeholder { color: var(--muted); }
button { font: inherit; font-size: 14px; line-height: 20px; color: var(--fg); background: none; border: 0; border-radius: 10px; height: 32px; min-width: 76px; padding: 0 12px; white-space: nowrap; cursor: pointer; transition: transform 120ms ease, background-color 120ms ease, color 120ms ease; }
button:hover { background: var(--surface); }
button:active:not(:disabled) { transform: scale(0.97); }
button:disabled { color: var(--muted); cursor: progress; }
input:focus-visible, button:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.primary, .solid, .done { height: 40px; padding: 0 18px; font-weight: 600; }
.primary, .primary:hover { background: var(--accent); color: var(--card); }
.solid, .solid:hover { background: var(--fg); color: var(--card); }
.primary:disabled, .solid:disabled { color: var(--card); }
.done, .actions button { background: var(--surface); }
.done:hover:not(:disabled), .actions button:hover:not(:disabled) { color: var(--accent); }
.danger { color: var(--bad); margin-left: auto; }

.message { font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
.message:not(:empty) { margin-top: 8px; }
.message[data-tone="good"] { color: var(--fg); }
.message[data-tone="bad"] { color: var(--bad); }
.finish { display: flex; align-items: center; gap: 16px; }
.finish p { font-size: 13px; color: var(--muted); }

.groups > * + * { margin-top: 32px; }
.card { list-style: none; margin: 0; padding: 8px 0; background: var(--card); border-radius: 16px; }
.row { padding: 12px 20px; }
.line { display: grid; grid-template-columns: 40px minmax(0, 1fr) auto; align-items: center; column-gap: 16px; }
.tile { width: 40px; height: 40px; border-radius: 12px; display: grid; place-items: center; font-size: 14px; font-weight: 650; background: var(--surface); color: var(--muted); transition: background-color 200ms ease, color 200ms ease; }
.row[data-state="unset"][data-required="false"] .tile { color: var(--fg); }
.row[data-state="file"] .tile, .row[data-state="env"] .tile { background: var(--accent); color: var(--card); }
.name { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 12px; }
.status { display: inline-flex; align-items: baseline; gap: 6px; font-size: 13px; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.row[data-state="loading"] .status { visibility: hidden; }
.dot { flex: none; align-self: center; width: 6px; height: 6px; border-radius: 50%; background: var(--muted); }
.row[data-state="file"] .status, .row[data-state="env"] .status { color: var(--fg); }
.row[data-state="file"] .dot, .row[data-state="env"] .dot { background: var(--accent); }
.adds { font-size: 14px; color: var(--muted); }
.actions { display: flex; justify-content: flex-end; gap: 8px; }
.panel { display: grid; grid-template-rows: 0fr; visibility: hidden; transition: grid-template-rows 240ms cubic-bezier(0.2, 0.8, 0.2, 1), visibility 0s linear 240ms; }
.row.open .panel { grid-template-rows: 1fr; visibility: visible; transition: grid-template-rows 240ms cubic-bezier(0.2, 0.8, 0.2, 1), visibility 0s; }
.panel-inner { min-height: 0; overflow: hidden; padding-left: 56px; }
.field { display: flex; align-items: center; gap: 8px; padding-top: 12px; }
.foot { margin-top: 8px; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; font-size: 13px; color: var(--muted); }
.row .message { padding-left: 56px; }

.note { max-width: 32rem; margin: 15vh auto 0; padding: 32px; background: var(--card); border-radius: 16px; }
.note .lead { margin-top: 8px; }

body.locked .any, body.locked .actions, body.locked .panel, body.locked .finish { display: none; }
@media (max-width: 72rem) {
  .shell { grid-template-columns: minmax(0, 1fr); max-width: 760px; gap: 40px; padding: 40px 24px 64px; }
  .side { position: static; }
}
@media (max-width: 40rem) {
  .shell { padding: 32px 16px 56px; }
  .row { padding: 12px 16px; }
  .line { grid-template-columns: 40px minmax(0, 1fr); }
  .actions { grid-column: 2; justify-content: flex-start; margin-top: 8px; }
  .panel-inner, .row .message { padding-left: 0; }
  .field { flex-wrap: wrap; }
  .field input { flex-basis: 100%; }
  .note { margin: 32px 16px 0; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; }
}
`;

// Runs in the browser. The token leaves the address bar at once and lives only in this closure.
const SCRIPT = `
(() => {
  const token = location.hash.slice(1);
  history.replaceState(null, "", location.pathname + location.search);
  const notice = document.getElementById("notice");
  if (!/^[A-Za-z0-9_-]{43,}$/.test(token)) {
    notice.textContent = "Open the address that search-router auth printed in the terminal: this page needs the token in it.";
    document.body.classList.add("locked");
    return;
  }
  const rows = new Map([...document.querySelectorAll(".row")].map((row) => [row.dataset.id, row]));
  const labelOf = (id) => rows.get(id)?.querySelector("h3")?.textContent ?? id;
  const count = document.getElementById("count");
  const segments = [...document.querySelectorAll(".meter span")];

  async function call(path, body) {
    const init = { headers: { "x-search-router-auth": token } };
    if (body !== undefined) {
      init.method = "POST";
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    try {
      const response = await fetch(path, init);
      return await response.json();
    } catch {
      return { ok: false, error: "search-router auth is not running any more." };
    }
  }

  function describe(row, status) {
    if (status.source === "file") return "Saved · " + status.length + " chars";
    if (status.source === "env") return "Env var · " + status.length + " chars";
    return row.dataset.required === "true" ? "Off" : "Keyless";
  }
  const envNote = (status) => (status.source === "env" ? " The environment variable is used while it is set." : "");

  function tally() {
    const states = [...rows.values()].map((row) => row.dataset.state);
    if (states.includes("loading")) return;
    const set = states.filter((s) => s === "file" || s === "env").length;
    count.textContent = set + " of " + rows.size + " set";
    segments.forEach((segment, i) => segment.classList.toggle("on", i < set));
  }

  function show(id, status) {
    const row = rows.get(id);
    if (row === undefined) return;
    const set = status.source !== "unset";
    const button = (action) => row.querySelector('[data-action="' + action + '"]');
    row.dataset.state = status.source;
    row.querySelector(".status-text").textContent = describe(row, status);
    button("edit").hidden = status.source === "env";
    button("edit").textContent = set ? "Change" : "Add key";
    button("test").hidden = !set;
    button("remove").hidden = status.source !== "file";
    if (button("sign-in") !== null) button("sign-in").hidden = set;
    tally();
  }

  async function refresh() {
    const state = await call("/api/state");
    if (!state.ok) {
      notice.textContent = state.error;
      return;
    }
    notice.textContent = "";
    for (const provider of state.providers) show(provider.id, provider.status);
  }

  function say(target, text, tone) {
    target.textContent = text;
    if (tone === undefined) delete target.dataset.tone;
    else target.dataset.tone = tone;
  }

  const toggleOf = (row) => row.querySelector('[data-action="edit"]');

  function close(row) {
    if (!row.classList.contains("open")) return;
    row.classList.remove("open");
    row.querySelector(".panel input").value = "";
    toggleOf(row).setAttribute("aria-expanded", "false");
  }

  function open(row) {
    for (const other of rows.values()) if (other !== row) close(other);
    row.classList.add("open");
    toggleOf(row).setAttribute("aria-expanded", "true");
    row.querySelector(".panel input").focus();
  }

  async function act(row, action) {
    const id = row.dataset.id;
    const message = row.querySelector(".message");
    if (action === "edit") {
      say(message, "");
      if (row.classList.contains("open")) close(row);
      else open(row);
    } else if (action === "cancel") {
      close(row);
      toggleOf(row).focus();
    } else if (action === "save") {
      const input = row.querySelector(".panel input");
      const value = input.value;
      input.value = "";
      if (value.trim() === "") {
        say(message, "Paste a key first.", "bad");
        input.focus();
        return;
      }
      const reply = await call("/api/save", { id, value });
      if (reply.ok) {
        show(id, reply.status);
        close(row);
        toggleOf(row).focus();
      }
      say(message, reply.ok ? "Saved." + envNote(reply.status) : reply.error, reply.ok ? "good" : "bad");
    } else if (action === "remove") {
      const reply = await call("/api/remove", { id });
      if (reply.ok) {
        show(id, reply.status);
        close(row);
        toggleOf(row).focus();
      }
      say(message, reply.ok ? "Removed from the key file." + envNote(reply.status) : reply.error, reply.ok ? undefined : "bad");
    } else if (action === "test") {
      say(message, "Testing…");
      const reply = await call("/api/test", { id });
      say(message, reply.ok ? (reply.passed ? "Works: " : "Failed: ") + reply.detail : reply.error, reply.ok && reply.passed ? "good" : "bad");
    } else if (action === "sign-in") {
      // Opened before the request, while the click still allows a new tab; the address follows.
      const tab = window.open("", "_blank");
      if (tab !== null) tab.opener = null;
      const reply = await call("/api/oauth/openrouter/start", {});
      if (reply.ok && tab !== null) tab.location.href = reply.url;
      else tab?.close();
      say(
        message,
        reply.ok ? (tab === null ? "Allow pop-ups for this page, then press Sign in again." : "Finish signing in on the new tab; this page updates when you come back.") : reply.error,
        reply.ok && tab !== null ? undefined : "bad",
      );
    }
  }

  document.addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    const row = button?.closest(".row");
    if (!row) return;
    button.disabled = true;
    try {
      await act(row, button.dataset.action);
    } finally {
      button.disabled = false;
    }
  });

  document.addEventListener("keydown", (event) => {
    const row = event.target.closest?.(".panel")?.closest(".row");
    if (!row) return;
    if (event.key === "Enter" && event.target.matches("input")) {
      event.preventDefault();
      row.querySelector('[data-action="save"]').click();
    } else if (event.key === "Escape") {
      close(row);
      toggleOf(row).focus();
    }
  });

  const anyInput = document.getElementById("any-key");
  const anySave = document.getElementById("any-save");
  const anyMessage = document.getElementById("any-message");
  async function saveAny() {
    const value = anyInput.value;
    anyInput.value = "";
    if (value.trim() === "") {
      say(anyMessage, "Paste a key first.", "bad");
      return;
    }
    anySave.disabled = true;
    try {
      const reply = await call("/api/save-any", { value });
      if (reply.ok) show(reply.id, reply.status);
      say(anyMessage, reply.ok ? "Saved as the " + labelOf(reply.id) + " key." + envNote(reply.status) : reply.error, reply.ok ? "good" : "bad");
    } finally {
      anySave.disabled = false;
    }
  }
  anySave.addEventListener("click", saveAny);
  anyInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    saveAny();
  });

  document.getElementById("done").addEventListener("click", async () => {
    const reply = await call("/api/done", {});
    document.body.classList.add("locked");
    notice.textContent = reply.ok ? "Done. You can close this tab." : reply.error;
    window.scrollTo(0, 0);
  });

  window.addEventListener("focus", refresh);
  refresh();
})();
`;

const MARK = `<svg class="mark" viewBox="0 0 36 36" aria-hidden="true"><rect width="36" height="36" rx="10"/><circle cx="16" cy="16" r="6.5"/><path d="M21 21l5.5 5.5"/></svg>`;
const KEY_ICON = `<svg class="key-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="6.5" cy="10" r="3.5"/><path d="M10 10h8M15.5 10v3"/></svg>`;

function row(entry: CatalogEntry): string {
  const label = escapeHtml(entry.label);
  const signIn = entry.signIn === undefined ? "" : `\n              <button type="button" data-action="sign-in" hidden>Sign in</button>`;
  return `
        <li class="row" data-id="${escapeHtml(entry.id)}" data-required="${entry.required}" data-state="loading">
          <div class="line">
            <span class="tile" aria-hidden="true">${escapeHtml(monogram(entry.label))}</span>
            <div class="who">
              <div class="name"><h3>${label}</h3><p class="status"><span class="dot" aria-hidden="true"></span><span class="status-text"></span></p></div>
              <p class="adds">${escapeHtml(entry.adds)}</p>
            </div>
            <div class="actions">
              <button type="button" data-action="test" title="Sends one real request to ${label}" hidden>Test</button>
              <button type="button" data-action="edit" aria-expanded="false" hidden>Add key</button>${signIn}
            </div>
          </div>
          <div class="panel">
            <div class="panel-inner">
              <div class="field">
                <input type="password" autocomplete="off" spellcheck="false" aria-label="${label} key" placeholder="Paste the ${label} key">
                <button type="button" class="solid" data-action="save">Save</button>
                <button type="button" data-action="cancel">Cancel</button>
              </div>
              <div class="foot">
                <p>Free tier: ${escapeHtml(entry.freeTier)}. <a href="${escapeHtml(entry.keyPage)}" target="_blank" rel="noopener noreferrer">Get a key ↗</a></p>
                <button type="button" class="danger" data-action="remove" hidden>Remove saved key</button>
              </div>
            </div>
          </div>
          <p class="message" aria-live="polite"></p>
        </li>`;
}

function htmlDocument(nonce: string, title: string, body: string, script: boolean): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
${body}${script ? `\n<script nonce="${nonce}">${SCRIPT}</script>` : ""}
</body>
</html>
`;
}

/** The page at `/`. `nonce` goes on the inline style and script and must match the response's content security policy. */
export function renderPage(nonce: string): string {
  const groups = GROUPS.map(({ role, title }) => {
    const rows = CATALOG.filter((entry) => entry.role === role).map(row).join("");
    return `    <section>\n      <h2>${title}</h2>\n      <ul class="card">${rows}\n      </ul>\n    </section>`;
  }).join("\n");
  const body = `<div class="shell">
  <aside class="side">
    <div class="brand">${MARK}<h1>search-router keys</h1></div>
    <p class="lead">Each key turns on a backend or raises its limit. Keys are saved in a file on this computer and never shown again.</p>
    <div class="progress">
      <div class="meter" aria-hidden="true">${"<span></span>".repeat(CATALOG.length)}</div>
      <p id="count" class="count" aria-live="polite"></p>
    </div>
    <p id="notice" class="notice" role="status" aria-live="polite"></p>
    <div class="any">
      <div class="bar">
        ${KEY_ICON}
        <input id="any-key" type="password" autocomplete="off" spellcheck="false" aria-label="Any key" placeholder="Paste any key">
        <button type="button" id="any-save" class="primary">Save</button>
      </div>
      <p class="hint">Recognised by its prefix. A key without one goes on its provider's row.</p>
      <p id="any-message" class="message" aria-live="polite"></p>
    </div>
    <div class="finish">
      <button type="button" id="done" class="done">Done</button>
      <p>Stops the local server. It also stops after 15 idle minutes.</p>
    </div>
  </aside>
  <main class="groups">
${groups}
  </main>
</div>`;
  return htmlDocument(nonce, "search-router keys", body, true);
}

export type CallbackOutcome = { ok: true; note: string } | { ok: false; error: string };

/** What the OpenRouter sign-in tab shows after the redirect back. Holds neither the key nor the page's token. */
export function renderCallbackPage(nonce: string, outcome: CallbackOutcome): string {
  const body = outcome.ok
    ? `<main class="note">\n  <h1>Signed in to OpenRouter</h1>\n  <p class="lead">The key is saved as OPENROUTER_API_KEY.${outcome.note === "" ? "" : ` ${escapeHtml(outcome.note)}`} You can close this tab.</p>\n</main>`
    : `<main class="note">\n  <h1>OpenRouter sign-in failed</h1>\n  <p class="lead">${escapeHtml(outcome.error)} Close this tab and press Sign in again on the keys page.</p>\n</main>`;
  return htmlDocument(nonce, "OpenRouter sign-in", body, false);
}
