// ROAR news: email sign-up with double opt-in, unsubscribe, and mailings.
//
// Two listeners, both on 127.0.0.1 by default:
// - public (PUBLIC_PORT, 8796): /subscribe, /confirm, /unsubscribe. Put this behind the web
//   server (Caddy) at the public address, e.g. https://news.laion.ai.
// - admin (ADMIN_PORT, 8797): settings, test email, subscribers, mailings. Never make this
//   public; open it through an SSH tunnel. Login with the token in DATA_DIR/admin-token.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  adminToken,
  adminTokenFile,
  counts,
  dataDir,
  db,
  defaultSettings,
  deliveryCounts,
  findByEmail,
  findByToken,
  getMailing,
  getSettings,
  newToken,
  now,
  saveSettings,
  type Mailing,
  type SettingKey,
  type Settings,
  type Subscriber,
} from './db';
import {
  type Composed,
  composedFromForm,
  composeEmail,
  composeProblem,
  emptyComposed,
} from './compose';
import {
  addUnsubscribeFooter,
  confirmationEmail,
  escapeHtml,
  normalizeEmail,
  send,
  smtpError,
  testEmail,
} from './mail';
import { resumeBulk } from './bulk';
import { adminPage, field, html, loginPage, publicPage } from './pages';
import {
  configured as mailConnected,
  disconnectMailbox,
  mailboxStatus,
  reconnectMailbox,
  startMailbox,
  tryMailbox,
} from './mailbox';
import { MAX_MAIL_REQUEST } from './mailpages';
import { isStatsToken, statsResponse, statsToken, statsTokenFile } from './stats';
import { internalFetch } from './internal';
import { allPeople, removePerson, setRole, type Role } from './people';
import { startNotifier } from './notify';
import { initWorkspace, workspaceDir } from './workspace';

const HOST = process.env.HOST ?? '127.0.0.1';
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT ?? 8796);
const ADMIN_PORT = Number(process.env.ADMIN_PORT ?? 8797);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);

type ServerLike = { requestIP(request: Request): { address: string } | null };

// ---- Helpers ----

const hits = new Map<string, number[]>();
function allow(key: string, limit: number, windowMs: number) {
  const t = Date.now();
  const recent = (hits.get(key) ?? []).filter((x) => t - x < windowMs);
  const ok = recent.length < limit;
  if (ok) recent.push(t);
  hits.set(key, recent);
  return ok;
}
setInterval(() => {
  const t = Date.now();
  for (const [key, list] of hits) if (list.every((x) => t - x > HOUR)) hits.delete(key);
}, 10 * MINUTE);

// Behind Caddy (and Cloudflare), the visitor's address comes in a header from the local proxy:
// X-Real-IP (Caddy sets it from Cloudflare's CF-Connecting-IP), else X-Forwarded-For.
function clientIp(req: Request, server: ServerLike) {
  const direct = server.requestIP(req)?.address ?? '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(direct)) return direct;
  const real = req.headers.get('x-real-ip')?.trim();
  const forwarded = (req.headers.get('x-forwarded-for') ?? '').split(',')[0]?.trim();
  return real || forwarded || direct;
}

async function readForm(req: Request): Promise<Record<string, string>> {
  const type = req.headers.get('content-type') ?? '';
  const out: Record<string, string> = {};
  if (type.includes('application/json')) {
    const data = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    for (const [key, value] of Object.entries(data ?? {})) out[key] = String(value ?? '');
  } else if (type.includes('form')) {
    const form = await req.formData();
    for (const [key, value] of form) if (typeof value === 'string') out[key] = value;
  }
  return out;
}

const redirect = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { Location: location, ...headers } });

// Every mailing carries the subscriber's own unsubscribe link: where the HTML has the
// {{UNSUBSCRIBE_URL}} placeholder, or else in a one-line footer with an Unsubscribe link.
const hasUnsubscribe = (body: string) => /\{\{\s*UNSUBSCRIBE_URL\s*\}\}/.test(body);
const personalize = (body: string, unsubscribeUrl: string) =>
  hasUnsubscribe(body)
    ? body.replace(/\{\{\s*UNSUBSCRIBE_URL\s*\}\}/g, escapeHtml(unsubscribeUrl))
    : addUnsubscribeFooter(body, unsubscribeUrl);

// The mail server refused the recipient for good (5xx), for example because the address does not
// exist. Trying again cannot help.
const recipientRefused = (error: unknown) => {
  const e = error as { code?: string; responseCode?: number };
  return e.code === 'EENVELOPE' && typeof e.responseCode === 'number' && e.responseCode >= 500;
};

// ---- Public: subscribe, confirm, unsubscribe ----

async function subscribe(req: Request, server: ServerLike, s: Settings, json: boolean) {
  const form = await readForm(req);
  const reply = (status: number, title: string, text: string, error?: string) =>
    json
      ? Response.json({ ok: status < 300, ...(error ? { error } : {}) }, { status })
      : html(publicPage(s.site_url, title, text), status);
  const done = () =>
    reply(
      200,
      'Check your inbox',
      'We sent you an email with a link. Click it to confirm your subscription. If nothing arrives within a few minutes, look in your spam folder.',
    );

  if (form.website) return done(); // honeypot field, filled only by bots
  const email = normalizeEmail(form.email ?? '');
  if (!email)
    return reply(
      400,
      'That address did not work',
      'Please go back and check the email address.',
      'invalid_email',
    );
  const ip = clientIp(req, server);
  if (!allow(`subscribe:${ip}`, 5, HOUR))
    return reply(429, 'Too many attempts', 'Please try again in an hour.', 'rate_limited');

  const source = (form.source ?? '').slice(0, 100) || null;
  let sub = findByEmail(email);
  if (!sub) {
    db.query(
      `INSERT INTO subscribers (email, status, token, source, created_at, signup_ip)
       VALUES ($email, 'pending', $token, $source, $created_at, $ip)`,
    ).run({ email, token: newToken(), source, created_at: now(), ip });
    sub = findByEmail(email);
  } else if (sub.status === 'confirmed') {
    return done(); // already on the list; same answer, so the form does not reveal who is
  } else if (sub.status === 'unsubscribed') {
    db.query(
      `UPDATE subscribers SET status = 'pending', signup_ip = $ip, source = COALESCE($source, source)
       WHERE id = $id`,
    ).run({ ip, source, id: sub.id });
  }
  if (!sub) return reply(500, 'Something went wrong', 'Please try again later.', 'internal');

  // At most one confirmation email per address every 10 minutes, and 200 per hour overall.
  if (sub.confirm_sent_at && Date.now() - Date.parse(sub.confirm_sent_at) < 10 * MINUTE)
    return done();
  if (confirming.has(sub.id)) return done();
  if (!allow('confirmations', 200, HOUR)) {
    log('confirmation limit reached, not sending to subscriber', sub.id);
    return done();
  }
  // Answer right away: the mail server takes seconds, and the visitor would stare at a
  // frozen page. The email goes out in the background.
  void sendConfirmation(s, sub.id, sub.email, sub.token);
  return done();
}

// Sends the confirmation email, retrying after 1 and 10 minutes if the mail server fails, but
// not when it refuses the address itself. If no try succeeds, confirm_sent_at stays empty, so
// signing up again tries again.
const confirming = new Set<number>();
async function sendConfirmation(s: Settings, id: number, email: string, token: string) {
  confirming.add(id);
  try {
    for (const wait of [0, MINUTE, 10 * MINUTE]) {
      if (wait) await Bun.sleep(wait);
      try {
        await send(s, { to: email, ...confirmationEmail(s, token) });
        db.query('UPDATE subscribers SET confirm_sent_at = $t WHERE id = $id').run({
          t: now(),
          id,
        });
        log('confirmation sent to subscriber', id);
        return;
      } catch (error) {
        log('confirmation failed for subscriber', id, smtpError(error));
        if (recipientRefused(error)) return;
      }
    }
  } finally {
    confirming.delete(id);
  }
}

function confirm(req: Request, url: URL, server: ServerLike, s: Settings) {
  const token = url.searchParams.get('t') ?? '';
  const sub = token ? findByToken(token) : null;
  const action = `/confirm?t=${encodeURIComponent(token)}`;
  if (!sub)
    return html(
      publicPage(
        s.site_url,
        'This link does not work',
        'It may be incomplete. Please sign up again on roar.laion.ai.',
      ),
      404,
    );
  if (sub.status === 'unsubscribed')
    return html(
      publicPage(
        s.site_url,
        'You unsubscribed earlier',
        'To get news again, please sign up again on roar.laion.ai.',
      ),
    );
  if (req.method === 'POST' && sub.status === 'pending') {
    db.query(
      `UPDATE subscribers SET status = 'confirmed', confirmed_at = $t, confirm_ip = $ip
       WHERE id = $id`,
    ).run({ t: now(), ip: clientIp(req, server), id: sub.id });
    log('subscriber confirmed', sub.id);
  }
  if (req.method === 'POST' || sub.status === 'confirmed')
    return html(
      publicPage(
        s.site_url,
        'You are subscribed',
        'Thank you. We will email you about deadlines, the review and the conference. Every email has a link to unsubscribe.',
      ),
    );
  // Confirm with a button, not on GET: mail scanners open links, people press buttons.
  return html(
    publicPage(
      s.site_url,
      'Confirm your subscription',
      `Get news about LAION ROAR 2027 at <strong>${escapeHtml(sub.email)}</strong>.`,
      { label: 'Confirm subscription', url: action },
    ),
  );
}

function unsubscribe(req: Request, url: URL, s: Settings) {
  const token = url.searchParams.get('t') ?? '';
  const sub = token ? findByToken(token) : null;
  if (!sub)
    return html(
      publicPage(
        s.site_url,
        'This link does not work',
        'It may be incomplete. Write to <a href="mailto:roar@laion.ai">roar@laion.ai</a> and we will take you off the list.',
      ),
      404,
    );
  // POST also covers one-click unsubscribe from mail apps (RFC 8058).
  if (req.method === 'POST' && sub.status !== 'unsubscribed') {
    db.query(
      "UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = $t WHERE id = $id",
    ).run({ t: now(), id: sub.id });
    log('subscriber unsubscribed', sub.id);
  }
  if (req.method === 'POST' || sub.status === 'unsubscribed')
    return html(
      publicPage(
        s.site_url,
        'You are unsubscribed',
        'You will not get any more emails from ROAR news. If this was a mistake, sign up again on roar.laion.ai.',
      ),
    );
  return html(
    publicPage(
      s.site_url,
      'Unsubscribe from ROAR news?',
      `<strong>${escapeHtml(sub.email)}</strong> will not get any more emails from us.`,
      { label: 'Unsubscribe', url: `/unsubscribe?t=${encodeURIComponent(token)}` },
    ),
  );
}

async function publicFetch(req: Request, server: ServerLike) {
  const url = new URL(req.url);
  if (
    !url.pathname.startsWith('/internal') &&
    Number(req.headers.get('content-length') ?? 0) > 1024 * 1024
  )
    return new Response('Too large', { status: 413 });
  const s = getSettings();
  const accept = req.headers.get('accept') ?? '';
  const json = accept.includes('application/json') && !accept.includes('text/html');
  switch (url.pathname) {
    case '/health':
      return new Response('ok');
    case '/subscribe':
      return req.method === 'POST'
        ? subscribe(req, server, s, json)
        : Response.redirect(`${s.site_url}/`, 302);
    case '/confirm':
      return confirm(req, url, server, s);
    case '/unsubscribe':
      return unsubscribe(req, url, s);
    case '/':
      return Response.redirect(`${s.site_url}/`, 302);
    default:
      // The stats page, at a secret link: /stats/<token>. A wrong token looks like any unknown page.
      if (url.pathname.startsWith('/stats/') && isStatsToken(url.pathname.slice(7)))
        return statsResponse(url);
      // The organizers' area, passkeys only (internal.ts).
      if (url.pathname === '/internal' || url.pathname.startsWith('/internal/'))
        return internalFetch(req, clientIp(req, server));
      return html(publicPage(s.site_url, 'Not found', 'This page does not exist.'), 404);
  }
}

// ---- Admin ----

const sessions = new Map<string, number>();
const SESSION_MS = 12 * HOUR;
const sha = (value: string) => createHash('sha256').update(value).digest();

function cookie(req: Request, name: string) {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

function loggedIn(req: Request) {
  const id = cookie(req, 'roar_admin');
  const expires = id ? sessions.get(id) : undefined;
  if (!id || !expires) return false;
  if (expires < Date.now()) {
    sessions.delete(id);
    return false;
  }
  return true;
}

// Only accept form posts from the admin page itself (opened at localhost through the tunnel).
// Browsers say where a request comes from in Sec-Fetch-Site. Origin is only a fallback: with
// the pages' no-referrer policy, browsers send "Origin: null" even for same-origin forms.
function sameOrigin(req: Request) {
  const site = req.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin' || site === 'none';
  const origin = req.headers.get('origin');
  if (!origin || origin === 'null') return !origin;
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname);
  } catch {
    return false;
  }
}

const statusLabel: Record<string, string> = {
  pending: 'waiting',
  confirmed: 'confirmed',
  unsubscribed: 'unsubscribed',
  draft: 'draft',
  sending: 'sending',
  sent: 'sent',
  stopped: 'stopped',
};
const day = (iso: string | null) => (iso ? escapeHtml(iso.slice(0, 16).replace('T', ' ')) : '');

function dashboard(flash?: { ok: boolean; text: string }, testTo = '') {
  const s = getSettings();
  const c = counts();
  const subs = db
    .query('SELECT * FROM subscribers ORDER BY id DESC LIMIT 500')
    .all() as Subscriber[];
  const security = (['starttls', 'tls', 'none'] as const)
    .map(
      (value) =>
        `<option value="${value}"${s.smtp_security === value ? ' selected' : ''}>${{ starttls: 'STARTTLS (port 587)', tls: 'TLS (port 465)', none: 'None (not recommended)' }[value]}</option>`,
    )
    .join('');
  const rows = subs
    .map(
      (sub) => `<tr>
        <td>${escapeHtml(sub.email)}</td>
        <td>${statusLabel[sub.status]}</td>
        <td>${day(sub.created_at)}</td>
        <td>${day(sub.confirmed_at)}</td>
        <td>${escapeHtml(sub.source ?? '')}</td>
        <td style="white-space:nowrap">
          ${sub.status !== 'unsubscribed' ? `<form method="post" action="/subscribers/unsubscribe" style="display:inline"><input type="hidden" name="id" value="${sub.id}"><button class="danger" type="submit">Unsubscribe</button></form>` : ''}
          <form method="post" action="/subscribers/delete" style="display:inline" onsubmit="return confirm('Delete this subscriber and every record of them?')"><input type="hidden" name="id" value="${sub.id}"><button class="danger" type="submit">Delete</button></form>
        </td></tr>`,
    )
    .join('');
  return adminPage(
    'ROAR news admin',
    `<div class="card">
      <h1>ROAR news</h1>
      <div class="stats">
        <div><b>${c.confirmed}</b>confirmed</div>
        <div><b>${c.pending}</b>waiting for confirmation</div>
        <div><b>${c.unsubscribed}</b>unsubscribed</div>
      </div>
      <p class="muted" style="margin:1rem 0 0">Stats page, no login, counts only (keep the link to
        yourself): <a href="${escapeHtml(s.public_url)}/stats/${statsToken}">${escapeHtml(s.public_url)}/stats/…</a></p>
    </div>

    <div class="card">
      <h2>Mail server</h2>
      <form method="post" action="/settings">
        <div class="grid">
          ${field('smtp_host', 'SMTP server', s.smtp_host)}
          ${field('smtp_port', 'Port', s.smtp_port, { hint: 'bude can reach 587, not 465' })}
          <label>Security<select name="smtp_security">${security}</select></label>
          ${field('smtp_user', 'Username', s.smtp_user)}
          ${field('smtp_pass', 'Password', '', {
            type: 'password',
            placeholder: s.smtp_pass ? 'Saved. Leave empty to keep it.' : 'Not set yet',
          })}
        </div>
        <h2>Sender</h2>
        <div class="grid">
          ${field('from_name', 'From name', s.from_name)}
          ${field('from_email', 'From address', s.from_email, { hint: 'Must be the mailbox above' })}
          ${field('reply_to', 'Reply-To', s.reply_to, { hint: 'Where replies go' })}
        </div>
        <h2>Links and speed</h2>
        <div class="grid">
          ${field('public_url', 'Public address of this service', s.public_url, { hint: 'Used in confirm and unsubscribe links' })}
          ${field('site_url', 'Website', s.site_url)}
          ${field('rate_per_minute', 'Emails per minute in a mailing', s.rate_per_minute, { hint: '1 to 120; the mail host may limit sending per hour' })}
        </div>
        <button type="submit">Save settings</button>
      </form>
    </div>

    <div class="card">
      <h2>Send a test email</h2>
      <p class="muted">Uses the saved settings. Save first if you changed anything.</p>
      <form method="post" action="/test" class="row">
        <label>To<input name="to" type="email" required value="${escapeHtml(testTo)}"></label>
        <button type="submit">Send test</button>
      </form>
    </div>

    ${internalCard()}

    ${mailboxCard(s)}

    <div class="card">
      <h2>Subscribers</h2>
      <p class="muted">Latest 500. <a href="/subscribers.csv">Download all as CSV</a>, with the sign-up and confirmation times and IP addresses that prove consent.</p>
      <table>
        <thead><tr><th>Email</th><th>Status</th><th>Signed up (UTC)</th><th>Confirmed</th><th>Source</th><th></th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" class="muted">Nobody yet.</td></tr>'}</tbody>
      </table>
    </div>`,
    flash,
  );
}

// The shared mailbox that admins read and answer on /internal/mail. Its password is entered here
// (SSH tunnel only), so it never passes through the public website.
function mailboxCard(s: Settings) {
  const security = (
    [
      ['tls', 'TLS (port 993)'],
      ['starttls', 'STARTTLS (port 143)'],
      ['none', 'None (not recommended)'],
    ] as const
  )
    .map(
      ([value, label]) =>
        `<option value="${value}"${s.imap_security === value ? ' selected' : ''}>${label}</option>`,
    )
    .join('');
  const status = mailboxStatus();
  const state = !mailConnected(s)
    ? 'Not connected yet.'
    : status.error
      ? `Not working: ${escapeHtml(status.error)}`
      : status.checkedAt
        ? 'Connected.'
        : 'Connecting…';
  return `<div class="card" id="mailbox">
      <h2>Shared mailbox</h2>
      <p class="muted">Admins read and answer it on <a href="${escapeHtml(s.public_url)}/internal/mail">${escapeHtml(s.public_url)}/internal/mail</a>. It sends through the SMTP server above, with its own login. Saving tries the login first. <b>${state}</b></p>
      <form method="post" action="/mailbox">
        <div class="grid">
          ${field('box_address', 'Address', s.box_address, { hint: 'Also the username' })}
          ${field('box_pass', 'Password', '', {
            type: 'password',
            hint: 'Of this mailbox',
            placeholder: s.box_pass ? 'Saved. Leave empty to keep it.' : 'Not set yet',
          })}
          ${field('box_name', 'Sender name', s.box_name, { hint: 'What recipients see' })}
          ${field('imap_host', 'IMAP server', s.imap_host, { hint: 'For receiving' })}
          ${field('imap_port', 'Port', s.imap_port, { hint: 'bude can reach 993 and 143' })}
          <label>Security<span>Of the IMAP server</span><select name="imap_security">${security}</select></label>
        </div>
        <button type="submit">Check and save</button>
      </form>
      ${mailConnected(s) ? `<form method="post" action="/mailbox/off" style="margin-top:1rem" onsubmit="return confirm('Disconnect the mailbox? The password, the copy of the emails and the drafts are deleted here; the emails stay on the mail server.')"><button class="danger" type="submit">Disconnect</button></form>` : ''}
    </div>`;
}

// People with access to /internal. Here only to approve the first admin (and as a way back in
// if no admin can sign in any more); after that, admins approve people on /internal/people.
function internalCard() {
  const s = getSettings();
  const rows = allPeople()
    .map((p) => {
      const act = (role: Role, label: string) =>
        `<form method="post" action="/people/role" style="display:inline"><input type="hidden" name="id" value="${p.id}"><input type="hidden" name="role" value="${role}"><button class="secondary" type="submit" style="padding:.25rem .7rem;font-size:.82rem">${label}</button></form>`;
      return `<tr><td>${escapeHtml(p.username)}${p.note ? `<br><span class="muted">${escapeHtml(p.note)}</span>` : ''}</td><td>${p.role === 'pending' ? 'asks for access' : p.role}</td><td>${day(p.created_at)}</td><td>${p.passkeys}</td>
        <td style="white-space:nowrap">${p.role !== 'admin' ? act('admin', p.role === 'pending' ? 'Approve as admin' : 'Make admin') : ''}${p.role === 'pending' ? act('member', 'Approve') : ''}
        <form method="post" action="/people/remove" style="display:inline" onsubmit="return confirm('Remove this person and their passkeys?')"><input type="hidden" name="id" value="${p.id}"><button class="danger" type="submit">Remove</button></form></td></tr>`;
    })
    .join('');
  return `<div class="card">
      <h2>Internal area</h2>
      <p class="muted">People with access to <a href="${escapeHtml(s.public_url)}/internal">${escapeHtml(s.public_url)}/internal</a> (passkeys only). Ask for access there, then approve yourself as admin here; after that, approve others on /internal/people.</p>
      <table>
        <thead><tr><th>Username</th><th>Role</th><th>Asked (UTC)</th><th>Passkeys</th><th></th></tr></thead>
        <tbody>${rows || '<tr><td colspan="5" class="muted">Nobody yet.</td></tr>'}</tbody>
      </table>
    </div>`;
}

const parseComposed = (source: string): Composed => ({ ...emptyComposed, ...JSON.parse(source) });

// The form for a mailing written as text; the service puts the text into the ROAR template.
function composeForm(action: string, subject: string, c: Composed, submit: string) {
  const example =
    'Hi everyone,&#10;&#10;Submissions for LAION ROAR 2027 are open. Here is what you need:&#10;&#10;- the author kit&#10;- the rules at https://roar.laion.ai/call-for-papers/';
  return `<form method="post" action="${action}">
      <input type="hidden" name="mode" value="text">
      ${field('subject', 'Subject', subject)}
      <div class="grid">
        ${field('label', 'Label (optional)', c.label, { hint: 'A small yellow tag above the headline', placeholder: 'News' })}
        ${field('headline', 'Headline (optional)', c.headline, { hint: 'Large text at the top', placeholder: 'Submissions are open' })}
      </div>
      <label>Text<span>A blank line starts a new paragraph. Lines starting with "- " make a list, a line starting with "## " a subheading. **bold**, [link text](https://…) and plain https:// links work.</span>
        <textarea name="text" required placeholder="${example}" style="font-family: inherit; font-size: .95rem; min-height: 18rem">${escapeHtml(c.text)}</textarea></label>
      <div class="grid">
        ${field('button_text', 'Button text (optional)', c.button_text, { placeholder: 'Read the call for papers' })}
        ${field('button_url', 'Button link', c.button_url, { placeholder: 'https://roar.laion.ai/call-for-papers/' })}
      </div>
      <label style="display:flex;gap:.5rem;align-items:center;font-weight:400"><input type="checkbox" name="key_dates"${c.key_dates ? ' checked' : ''} style="width:auto;margin:0"> Add the key dates table from the template</label>
      <label>Sign-off<span>Comes last, after the button and the key dates.</span>
        <textarea name="sign_off" rows="2" style="font-family: inherit; font-size: .95rem; min-height: 0">${escapeHtml(c.sign_off)}</textarea></label>
      <button type="submit">${submit}</button>
    </form>`;
}

function mailingsPage(
  flash?: { ok: boolean; text: string },
  draft: { subject: string; c: Composed } = { subject: '', c: emptyComposed },
) {
  const mailings = db.query('SELECT * FROM mailings ORDER BY id DESC').all() as Mailing[];
  const rows = mailings
    .map((m) => {
      const d = deliveryCounts(m.id);
      return `<tr><td><a href="/mailings/${m.id}">${escapeHtml(m.subject)}</a></td><td>${statusLabel[m.status]}</td><td>${day(m.created_at)}</td><td>${d.sent}</td><td>${d.failed}</td></tr>`;
    })
    .join('');
  return adminPage(
    'Mailings',
    `<div class="card">
      <h1>Mailings</h1>
      <table>
        <thead><tr><th>Subject</th><th>Status</th><th>Created (UTC)</th><th>Sent</th><th>Failed</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="5" class="muted">No mailings yet.</td></tr>'}</tbody>
      </table>
    </div>
    <div class="card">
      <h2>New mailing</h2>
      <p class="muted">Write the text. It goes into the ROAR email template, with the logo, the footer and each subscriber's own Unsubscribe link. Saving makes a draft: you see a preview and can send yourself a test before anything goes out.</p>
      ${composeForm('/mailings', draft.subject, draft.c, 'Save draft and preview')}
      <details style="margin-top:1.5rem"><summary class="muted">Or paste your own HTML</summary>
        <p class="muted">Paste a copy of newsletter/roar-email-template.html with your text. Its Unsubscribe link points to {{UNSUBSCRIBE_URL}}, where each subscriber gets their own link. HTML without that placeholder gets a one-line footer with an Unsubscribe link.</p>
        <form method="post" action="/mailings">
          ${field('subject', 'Subject', '')}
          <label>HTML<textarea name="html" required></textarea></label>
          <button type="submit">Save draft</button>
        </form>
      </details>
    </div>`,
    flash,
  );
}

function mailingPage(m: Mailing, flash?: { ok: boolean; text: string }, testTo = '') {
  const d = deliveryCounts(m.id);
  const audience = counts().confirmed;
  const failures = db
    .query(
      `SELECT s.email, d.error FROM deliveries d JOIN subscribers s ON s.id = d.subscriber_id
       WHERE d.mailing_id = $id AND d.status = 'failed' ORDER BY d.at DESC LIMIT 50`,
    )
    .all({ id: m.id }) as { email: string; error: string }[];
  const editable = m.status === 'draft';
  const actions = {
    draft: `${
      hasUnsubscribe(m.html)
        ? ''
        : '<p class="muted">This HTML has no {{UNSUBSCRIBE_URL}} placeholder, so the service adds a one-line footer with an Unsubscribe link. The preview shows it.</p>'
    }<form method="post" action="/mailings/${m.id}/send" onsubmit="return confirm('Send to ${audience} subscribers now?')">
          <label style="display:flex;gap:.5rem;align-items:center;font-weight:400"><input type="checkbox" name="checked" required style="width:auto;margin:0"> I sent myself a test and it looks right</label>
          <button type="submit">Send to ${audience} confirmed subscribers</button>
        </form>`,
    sending: `<p>Sending: ${d.sent} sent, ${d.failed} failed so far.</p><form method="post" action="/mailings/${m.id}/stop"><button class="secondary" type="submit">Stop sending</button></form><meta http-equiv="refresh" content="10">`,
    stopped: `<p>Stopped after ${d.sent} sent, ${d.failed} failed.</p><form method="post" action="/mailings/${m.id}/resume"><button type="submit">Resume sending</button></form>`,
    sent: `<p>Finished ${day(m.finished_at)}: ${d.sent} sent, ${d.failed} failed.</p>${d.failed ? `<form method="post" action="/mailings/${m.id}/retry"><button class="secondary" type="submit">Retry the ${d.failed} failed</button></form>` : ''}`,
  }[m.status];
  return adminPage(
    m.subject,
    `<div class="card">
      <h1>${escapeHtml(m.subject)}</h1>
      <p class="muted">Status: ${statusLabel[m.status]} · created ${day(m.created_at)}</p>
      ${actions}
    </div>
    <div class="card">
      <h2>Test</h2>
      <form method="post" action="/mailings/${m.id}/test" class="row">
        <label>Send a test to<input name="to" type="email" required value="${escapeHtml(testTo)}"></label>
        <button class="secondary" type="submit">Send test</button>
      </form>
    </div>
    ${
      failures.length
        ? `<div class="card"><h2>Failed</h2><table><thead><tr><th>Email</th><th>Error</th></tr></thead><tbody>${failures
            .map(
              (f) =>
                `<tr><td>${escapeHtml(f.email)}</td><td>${escapeHtml(f.error ?? '')}</td></tr>`,
            )
            .join('')}</tbody></table></div>`
        : ''
    }
    <div class="card"><h2>Preview</h2><iframe src="/mailings/${m.id}/preview?v=${encodeURIComponent(m.html.length + m.subject)}" title="Preview"></iframe></div>
    ${
      editable
        ? `<div class="card"><h2>Edit</h2>
            ${
              m.source
                ? composeForm(
                    `/mailings/${m.id}/update`,
                    m.subject,
                    parseComposed(m.source),
                    'Save',
                  )
                : `<form method="post" action="/mailings/${m.id}/update">
              ${field('subject', 'Subject', m.subject)}
              <label>HTML<textarea name="html" required>${escapeHtml(m.html)}</textarea></label>
              <button type="submit">Save</button>
            </form>`
            }
            <form method="post" action="/mailings/${m.id}/delete" onsubmit="return confirm('Delete this draft?')" style="margin-top:1rem"><button class="danger" type="submit">Delete draft</button></form>
          </div>`
        : ''
    }`,
    flash,
  );
}

async function adminFetch(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (req.method === 'POST' && !sameOrigin(req)) return new Response('Forbidden', { status: 403 });

  if (path === '/login') {
    if (req.method !== 'POST') return html(loginPage());
    if (!allow('login', 10, 15 * MINUTE))
      return html(loginPage('Too many attempts. Wait 15 minutes.'), 429);
    const form = await readForm(req);
    if (!timingSafeEqual(sha(form.token ?? ''), sha(adminToken)))
      return html(loginPage('That token is not right.'), 401);
    const id = randomBytes(32).toString('base64url');
    sessions.set(id, Date.now() + SESSION_MS);
    log('admin login');
    return redirect('/', {
      'Set-Cookie': `roar_admin=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`,
    });
  }
  if (!loggedIn(req)) return redirect('/login');

  if (path === '/logout' && req.method === 'POST') {
    const id = cookie(req, 'roar_admin');
    if (id) sessions.delete(id);
    return redirect('/login', {
      'Set-Cookie': 'roar_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
    });
  }

  if (path === '/' && req.method === 'GET') {
    const saved = url.searchParams.get('saved');
    return html(dashboard(saved ? { ok: true, text: 'Settings saved.' } : undefined));
  }

  if (path === '/settings' && req.method === 'POST') {
    const form = await readForm(req);
    const values: Partial<Settings> = {};
    for (const key of Object.keys(defaultSettings) as SettingKey[]) {
      const value = (form[key] ?? '').trim();
      if (key === 'smtp_pass') {
        if (form[key]) values.smtp_pass = form[key];
        continue;
      }
      if (form[key] === undefined) continue;
      values[key] = key.endsWith('_url') ? value.replace(/\/+$/, '') : value;
    }
    const port = Number(values.smtp_port);
    const rate = Number(values.rate_per_minute);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return html(dashboard({ ok: false, text: 'The port must be a number like 587.' }));
    if (!Number.isFinite(rate) || rate < 1 || rate > 120)
      return html(dashboard({ ok: false, text: 'Emails per minute must be between 1 and 120.' }));
    saveSettings(values);
    log('settings saved');
    return redirect('/?saved=1');
  }

  if (path === '/mailbox' && req.method === 'POST') {
    const form = await readForm(req);
    const before = getSettings();
    const values: Partial<Settings> = {};
    for (const key of [
      'box_address',
      'box_name',
      'imap_host',
      'imap_port',
      'imap_security',
    ] as const)
      values[key] = (form[key] ?? before[key]).trim();
    if (form.box_pass) values.box_pass = form.box_pass;
    const s = { ...before, ...values };
    const bad = (text: string) => html(dashboard({ ok: false, text }));
    const address = s.box_address;
    if (!/^[^\s@]+@[^\s@]+$/.test(address)) return bad('Enter the address of the mailbox.');
    if (!/^\d{1,5}$/.test(s.imap_port)) return bad('The port must be a number like 993.');
    if (!['tls', 'starttls', 'none'].includes(s.imap_security)) return bad('Choose the security.');
    if (!s.box_pass) return bad('Enter the password of the mailbox.');
    const moved = address.toLowerCase() !== before.box_address.toLowerCase();
    if (moved && !form.box_pass) return bad('Another mailbox needs its own password.');
    const { reading, sending } = await tryMailbox(s);
    if (reading || sending) {
      log('mailbox settings refused:', reading || 'reading works', '/', sending || 'sending works');
      return bad(
        `Not saved. Reading: ${reading || 'works'}\nSending: ${sending || 'works'}\nCheck the address and the password.`,
      );
    }
    saveSettings(values);
    reconnectMailbox(moved);
    log('mailbox connected');
    return html(
      dashboard({
        ok: true,
        text: `Connected: reading and sending both work. The emails are on ${s.public_url}/internal/mail in a moment.`,
      }),
    );
  }
  if (path === '/mailbox/off' && req.method === 'POST') {
    disconnectMailbox();
    log('mailbox disconnected');
    return html(dashboard({ ok: true, text: 'The mailbox is disconnected.' }));
  }

  if (path === '/test' && req.method === 'POST') {
    const form = await readForm(req);
    const to = normalizeEmail(form.to ?? '');
    if (!to) return html(dashboard({ ok: false, text: 'Enter a valid address.' }));
    const s = getSettings();
    try {
      const info = await send(s, { to, ...testEmail(s) });
      log('test email sent', info.response);
      return html(
        dashboard(
          {
            ok: true,
            text: `Sent to ${to}. The mail server answered: ${info.response}. Check that inbox, and its spam folder.`,
          },
          to,
        ),
      );
    } catch (error) {
      log('test email failed', smtpError(error));
      return html(dashboard({ ok: false, text: `Sending failed: ${smtpError(error)}` }, to));
    }
  }

  if ((path === '/people/role' || path === '/people/remove') && req.method === 'POST') {
    const form = await readForm(req);
    const id = Number(form.id);
    const error =
      path === '/people/role'
        ? ['member', 'admin'].includes(form.role ?? '')
          ? setRole(id, form.role as Role, 'admin page')
          : 'Unknown role.'
        : removePerson(id);
    log('internal access changed on the admin page:', path, id, form.role ?? '');
    return html(dashboard(error ? { ok: false, text: error } : { ok: true, text: 'Saved.' }));
  }

  if (path === '/subscribers.csv' && req.method === 'GET') {
    const subs = db.query('SELECT * FROM subscribers ORDER BY id').all() as Subscriber[];
    const columns = [
      'email',
      'status',
      'created_at',
      'signup_ip',
      'confirm_sent_at',
      'confirmed_at',
      'confirm_ip',
      'unsubscribed_at',
      'source',
    ] as const;
    const csv = [
      columns.join(','),
      ...subs.map((sub) =>
        columns.map((c) => `"${String(sub[c] ?? '').replace(/"/g, '""')}"`).join(','),
      ),
    ].join('\n');
    return new Response(`${csv}\n`, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="roar-subscribers-${now().slice(0, 10)}.csv"`,
      },
    });
  }

  if (
    (path === '/subscribers/delete' || path === '/subscribers/unsubscribe') &&
    req.method === 'POST'
  ) {
    const id = Number((await readForm(req)).id);
    if (path.endsWith('delete')) {
      db.query('DELETE FROM subscribers WHERE id = $id').run({ id });
      log('subscriber deleted', id);
    } else {
      db.query(
        "UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = $t WHERE id = $id",
      ).run({ t: now(), id });
      log('subscriber unsubscribed by admin', id);
    }
    return redirect('/');
  }

  if (path === '/mailings') {
    if (req.method === 'GET') return html(mailingsPage());
    const form = await readForm(req);
    const subject = (form.subject ?? '').trim();
    if (form.mode === 'text') {
      const c = composedFromForm(form);
      const problem = subject ? composeProblem(c) : 'Write a subject.';
      if (problem) return html(mailingsPage({ ok: false, text: problem }, { subject, c }));
      db.query(
        `INSERT INTO mailings (subject, html, source, status, created_at)
         VALUES ($subject, $html, $source, 'draft', $t)`,
      ).run({ subject, html: composeEmail(subject, c), source: JSON.stringify(c), t: now() });
      const id = (db.query('SELECT last_insert_rowid() AS id').get() as { id: number }).id;
      return redirect(`/mailings/${id}`);
    }
    if (!subject || !form.html)
      return html(mailingsPage({ ok: false, text: 'Subject and HTML are both needed.' }));
    db.query(
      "INSERT INTO mailings (subject, html, status, created_at) VALUES ($subject, $html, 'draft', $t)",
    ).run({ subject, html: form.html, t: now() });
    const id = (db.query('SELECT last_insert_rowid() AS id').get() as { id: number }).id;
    return redirect(`/mailings/${id}`);
  }

  const match = path.match(/^\/mailings\/(\d+)(?:\/([a-z]+))?$/);
  if (match) {
    const m = getMailing(Number(match[1]));
    if (!m) return html(mailingsPage({ ok: false, text: 'That mailing does not exist.' }), 404);
    const action = match[2] ?? '';
    if (req.method === 'GET' && action === '') return html(mailingPage(m));
    if (req.method === 'GET' && action === 'preview')
      return new Response(personalize(m.html, '#unsubscribe'), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy':
            "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'",
          'X-Frame-Options': 'SAMEORIGIN',
        },
      });
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const form = await readForm(req);
    switch (action) {
      case 'update': {
        if (m.status !== 'draft') return redirect(`/mailings/${m.id}`);
        if (m.source) {
          const subject = (form.subject ?? '').trim() || m.subject;
          const c = composedFromForm(form);
          const problem = composeProblem(c);
          if (problem)
            return html(
              mailingPage(
                { ...m, subject, source: JSON.stringify(c) },
                { ok: false, text: problem },
              ),
            );
          db.query(
            'UPDATE mailings SET subject = $subject, html = $html, source = $source WHERE id = $id',
          ).run({ subject, html: composeEmail(subject, c), source: JSON.stringify(c), id: m.id });
          return html(mailingPage(getMailing(m.id)!, { ok: true, text: 'Saved.' }));
        }
        db.query('UPDATE mailings SET subject = $subject, html = $html WHERE id = $id').run({
          subject: (form.subject ?? m.subject).trim() || m.subject,
          html: form.html || m.html,
          id: m.id,
        });
        return html(mailingPage(getMailing(m.id)!, { ok: true, text: 'Saved.' }));
      }
      case 'delete':
        if (m.status === 'draft') db.query('DELETE FROM mailings WHERE id = $id').run({ id: m.id });
        return redirect('/mailings');
      case 'test': {
        const to = normalizeEmail(form.to ?? '');
        if (!to) return html(mailingPage(m, { ok: false, text: 'Enter a valid address.' }));
        const s = getSettings();
        try {
          await send(s, {
            to,
            subject: `[Test] ${m.subject}`,
            html: personalize(m.html, `${s.public_url}/unsubscribe?t=test`),
          });
          return html(mailingPage(m, { ok: true, text: `Test sent to ${to}.` }, to));
        } catch (error) {
          return html(
            mailingPage(m, { ok: false, text: `Sending failed: ${smtpError(error)}` }, to),
          );
        }
      }
      case 'send':
        if (m.status === 'draft') {
          db.query("UPDATE mailings SET status = 'sending', started_at = $t WHERE id = $id").run({
            t: now(),
            id: m.id,
          });
          log('mailing started', m.id);
        }
        return redirect(`/mailings/${m.id}`);
      case 'stop':
        if (m.status === 'sending')
          db.query("UPDATE mailings SET status = 'stopped' WHERE id = $id").run({ id: m.id });
        return redirect(`/mailings/${m.id}`);
      case 'resume':
        if (m.status === 'stopped')
          db.query("UPDATE mailings SET status = 'sending' WHERE id = $id").run({ id: m.id });
        return redirect(`/mailings/${m.id}`);
      case 'retry':
        if (m.status === 'sent') {
          db.query("DELETE FROM deliveries WHERE mailing_id = $id AND status = 'failed'").run({
            id: m.id,
          });
          db.query("UPDATE mailings SET status = 'sending', finished_at = NULL WHERE id = $id").run(
            {
              id: m.id,
            },
          );
        }
        return redirect(`/mailings/${m.id}`);
    }
  }
  return new Response('Not found', { status: 404 });
}

// ---- Sending worker: one email at a time, at the configured rate ----

async function tick() {
  let wait = 5000;
  try {
    const m = db
      .query("SELECT * FROM mailings WHERE status = 'sending' ORDER BY id LIMIT 1")
      .get() as Mailing | null;
    if (m) {
      const next = db
        .query(
          `SELECT * FROM subscribers s
           WHERE s.status = 'confirmed' AND s.confirmed_at <= $started
             AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.mailing_id = $id AND d.subscriber_id = s.id)
           ORDER BY s.id LIMIT 1`,
        )
        .get({ id: m.id, started: m.started_at }) as Subscriber | null;
      if (!next) {
        db.query("UPDATE mailings SET status = 'sent', finished_at = $t WHERE id = $id").run({
          t: now(),
          id: m.id,
        });
        log('mailing finished', m.id, deliveryCounts(m.id));
        wait = 1000;
      } else {
        const s = getSettings();
        const unsubscribeUrl = `${s.public_url}/unsubscribe?t=${encodeURIComponent(next.token)}`;
        const record = db.query(
          `INSERT OR REPLACE INTO deliveries (mailing_id, subscriber_id, status, error, at)
           VALUES ($mailing, $subscriber, $status, $error, $at)`,
        );
        try {
          await send(s, {
            to: next.email,
            subject: m.subject,
            html: personalize(m.html, unsubscribeUrl),
            headers: {
              'List-Unsubscribe': `<${unsubscribeUrl}>`,
              'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
            },
          });
          record.run({
            mailing: m.id,
            subscriber: next.id,
            status: 'sent',
            error: null,
            at: now(),
          });
        } catch (error) {
          record.run({
            mailing: m.id,
            subscriber: next.id,
            status: 'failed',
            error: smtpError(error).slice(0, 500),
            at: now(),
          });
          log('delivery failed', m.id, next.id, smtpError(error));
        }
        const rate = Math.min(Math.max(Number(s.rate_per_minute) || 10, 1), 120);
        wait = Math.round(MINUTE / rate);
      }
    }
  } catch (error) {
    log('worker error', String(error));
    wait = 10_000;
  }
  setTimeout(tick, wait);
}

// ---- Start ----

initWorkspace();

const onError = (error: Error) => {
  log('request error', error.stack ?? String(error));
  return new Response('Internal error', { status: 500 });
};

Bun.serve({
  hostname: HOST,
  port: PUBLIC_PORT,
  // Attachments on /internal/mail; everything else takes 1 MB (here and in internal.ts).
  maxRequestBodySize: MAX_MAIL_REQUEST,
  fetch: (req, server) => publicFetch(req, server),
  error: onError,
});
Bun.serve({
  hostname: HOST,
  port: ADMIN_PORT,
  maxRequestBodySize: 5 * 1024 * 1024,
  fetch: (req) => adminFetch(req),
  error: onError,
});
setTimeout(tick, 2000);
startNotifier();
startMailbox();
resumeBulk();

log(`ROAR news: public on http://${HOST}:${PUBLIC_PORT}, admin on http://${HOST}:${ADMIN_PORT}`);
log(`data in ${dataDir}; admin token in ${adminTokenFile}; stats link token in ${statsTokenFile}`);
log(`internal workspace (git) in ${workspaceDir}`);
