// HTML for the public pages (confirm, unsubscribe) and the admin page.
import { escapeHtml } from './mail';

const css = `
:root {
  color-scheme: light dark;
  --bg: #e8edf0; --card: #ffffff; --text: #061220; --muted: #536778; --line: #dde4ea;
  --accent: #f5c84c; --link: #10283d; --field: #ffffff; --ok: #1f7a4d; --err: #b3261e;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #02070d; --card: #061220; --text: #eef3f7; --muted: #9db0c0; --line: #1d374e;
    --link: #f5c84c; --field: #0b1c2d; --ok: #6fd3a0; --err: #ff8a80;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--bg); color: var(--text);
  font: 16px/1.55 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
}
a { color: var(--link); }
.wrap { max-width: 34rem; margin: 0 auto; padding: 2rem 1rem; }
.wrap.wide { max-width: 64rem; }
.card { background: var(--card); border-radius: 18px; padding: 2rem; margin-bottom: 1.25rem; }
.brand { display: flex; gap: .75rem; align-items: center; font-weight: 700; letter-spacing: .04em; margin-bottom: 1.5rem; }
.brand img { width: 40px; height: 40px; border-radius: 9px; }
h1 { font-family: Georgia, 'Times New Roman', serif; font-size: 1.9rem; line-height: 1.2; margin: 0 0 .75rem; }
h2 { font-size: 1.15rem; margin: 0 0 1rem; }
p { margin: 0 0 1rem; }
.muted { color: var(--muted); font-size: .92rem; }
button, .button {
  display: inline-block; border: 0; border-radius: 999px; padding: .75rem 1.4rem; cursor: pointer;
  background: var(--accent); color: #061220; font: inherit; font-weight: 700; text-decoration: none;
}
button.secondary { background: transparent; color: var(--text); border: 1px solid var(--line); font-weight: 600; }
button.danger { background: transparent; color: var(--err); border: 1px solid var(--line); font-weight: 600; padding: .35rem .8rem; font-size: .85rem; }
label { display: block; font-size: .9rem; font-weight: 600; margin: 0 0 .9rem; }
label span { display: block; color: var(--muted); font-weight: 400; font-size: .82rem; }
input, select, textarea {
  display: block; width: 100%; margin-top: .3rem; padding: .6rem .7rem; font: inherit; font-size: .95rem;
  color: var(--text); background: var(--field); border: 1px solid var(--line); border-radius: 10px;
}
textarea { font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace; font-size: .8rem; min-height: 16rem; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: 0 1.25rem; }
.row { display: flex; gap: .75rem; align-items: end; flex-wrap: wrap; }
.row label { flex: 1; min-width: 14rem; margin: 0; }
.stats { display: flex; gap: 2rem; flex-wrap: wrap; }
.stats b { display: block; font-size: 1.8rem; line-height: 1.1; }
table { width: 100%; border-collapse: collapse; font-size: .88rem; }
th, td { text-align: left; padding: .5rem .5rem .5rem 0; border-top: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 600; }
.flash { border-radius: 12px; padding: .8rem 1rem; margin-bottom: 1.25rem; border: 1px solid var(--line); background: var(--card); }
.flash.ok { border-color: var(--ok); color: var(--ok); }
.flash.err { border-color: var(--err); color: var(--err); white-space: pre-wrap; }
nav { display: flex; gap: 1.25rem; margin-bottom: 1.25rem; font-weight: 600; }
iframe { width: 100%; height: 40rem; border: 1px solid var(--line); border-radius: 12px; background: #fff; }
`;

export function document(title: string, body: string, wide = false, extraCss = '') {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${css}${extraCss}</style>
</head>
<body><main class="wrap${wide ? ' wide' : ''}">${body}</main></body>
</html>`;
}

export function html(body: string, status = 200, headers: Record<string, string> = {}) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      ...headers,
    },
  });
}

// ---- Public pages ----

export function publicPage(
  siteUrl: string,
  title: string,
  text: string,
  action?: { label: string; url: string },
) {
  const form = action
    ? `<form method="post" action="${escapeHtml(action.url)}"><button type="submit">${escapeHtml(action.label)}</button></form>`
    : `<p><a class="button" href="${escapeHtml(siteUrl)}/">Back to roar.laion.ai</a></p>`;
  return document(
    title,
    `<div class="card">
      <div class="brand"><img src="${escapeHtml(siteUrl)}/apple-touch-icon.png" alt="">LAION ROAR 2027</div>
      <h1>${escapeHtml(title)}</h1>
      <p>${text}</p>
      ${form}
    </div>
    <p class="muted">LAION e.V. · <a href="mailto:roar@laion.ai">roar@laion.ai</a> · <a href="https://laion.ai/impressum">Impressum</a> · <a href="https://laion.ai/privacy-policy">Privacy</a></p>`,
  );
}

// ---- Admin ----

export function loginPage(error = '') {
  return document(
    'ROAR news admin',
    `<div class="card">
      <h1>ROAR news admin</h1>
      ${error ? `<div class="flash err">${escapeHtml(error)}</div>` : ''}
      <form method="post" action="/login">
        <label>Admin token<span>On bude: cat /mnt/md3/laion-roar/newsletter/data/admin-token</span>
          <input type="password" name="token" autocomplete="current-password" required autofocus></label>
        <button type="submit">Log in</button>
      </form>
    </div>`,
  );
}

export function adminPage(title: string, body: string, flash?: { ok: boolean; text: string }) {
  return document(
    title,
    `<nav><a href="/">Settings and subscribers</a><a href="/mailings">Mailings</a><form method="post" action="/logout" style="margin-left:auto"><button class="secondary" type="submit" style="padding:.2rem .8rem">Log out</button></form></nav>
    ${flash ? `<div class="flash ${flash.ok ? 'ok' : 'err'}">${escapeHtml(flash.text)}</div>` : ''}
    ${body}`,
    true,
  );
}

export const field = (
  name: string,
  label: string,
  value: string,
  options: { type?: string; hint?: string; placeholder?: string } = {},
) =>
  `<label>${escapeHtml(label)}${options.hint ? `<span>${escapeHtml(options.hint)}</span>` : ''}
    <input name="${name}" type="${options.type ?? 'text'}" value="${escapeHtml(value)}"${options.placeholder ? ` placeholder="${escapeHtml(options.placeholder)}"` : ''} autocomplete="off"></label>`;
