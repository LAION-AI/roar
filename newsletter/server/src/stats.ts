// Statistics page: numbers and charts about the sign-ups, never an address. It is public but sits
// at a secret link, https://news.laion.ai/stats/<token>, so it opens on a phone without a login.
// The token is created on first start in DATA_DIR/stats-token. If the link leaks, only counts are
// exposed; to change it, delete that file and restart the service.
//
// One query over the subscribers table per minute at most (the page is cached for 60 seconds),
// rendered on the server: no JavaScript, no files to load, charts as inline SVG.
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, db, newToken } from './db';
import { escapeHtml } from './mail';
import { document, html } from './pages';

const tokenFile = join(dataDir, 'stats-token');
if (!existsSync(tokenFile)) writeFileSync(tokenFile, `${newToken()}\n`, { mode: 0o600 });
export const statsTokenFile = tokenFile;
export const statsToken = readFileSync(tokenFile, 'utf8').trim();

const sha = (value: string) => createHash('sha256').update(value).digest();
const expected = sha(statsToken);
export const isStatsToken = (value: string) => timingSafeEqual(sha(value), expected);

// ---- Dates (days are counted in Berlin time) ----

const TZ = 'Europe/Berlin';
const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const timeFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});
const hourFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  hour: '2-digit',
  hour12: false,
});
const dayOf = (iso: string) => dayFormat.format(new Date(iso)); // "2026-12-08"
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const short = (day: string) => `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
const ms = (iso: string) => Date.parse(iso);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// ---- Kinds of address, from the domain only (the domain itself is never shown) ----

const FREE_MAIL = new Set(
  (
    'gmail.com googlemail.com outlook.com hotmail.com live.com msn.com yahoo.com icloud.com me.com ' +
    'mac.com aol.com proton.me protonmail.com pm.me gmx.de gmx.net gmx.com gmx.at gmx.ch web.de ' +
    't-online.de freenet.de posteo.de mailbox.org tutanota.com tuta.io fastmail.com zoho.com ' +
    'yandex.com yandex.ru mail.ru qq.com 163.com 126.com naver.com hey.com duck.com'
  ).split(' '),
);
const RESEARCH = new Set(
  (
    'ethz.ch epfl.ch mpg.de fz-juelich.de helmholtz.de kit.edu inria.fr cnrs.fr tum.de lmu.de ' +
    'rwth-aachen.de charite.de dkfz.de desy.de cern.ch mila.quebec vectorinstitute.ai ellis.eu'
  ).split(' '),
);
function kindOf(domain: string) {
  if (FREE_MAIL.has(domain) || /^(hotmail|outlook|yahoo|live)\.[a-z.]+$/.test(domain))
    return 'Personal mail (Gmail, Outlook, …)';
  const tail = domain.split('.').slice(-2).join('.');
  if (
    /\.edu(\.[a-z]{2})?$|\.ac\.[a-z]{2}$/.test(domain) ||
    RESEARCH.has(domain) ||
    RESEARCH.has(tail) ||
    /(^|[.-])(uni|univ|university|universite|universidad|universita|tu|fh|hs)[.-]/.test(domain)
  )
    return 'Universities and research';
  return 'Companies and other';
}

// Only short slugs from our own forms are shown as a source ("footer"); anything else is "other".
const sourceOf = (source: string | null) =>
  !source ? '(none)' : /^[\w./#:-]{1,40}$/.test(source) ? source : 'other';

// ---- Data ----

type Row = {
  status: 'pending' | 'confirmed' | 'unsubscribed';
  source: string | null;
  created_at: string;
  confirm_sent_at: string | null;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
  domain: string;
};
type MailingRow = {
  subject: string;
  status: string;
  started_at: string | null;
  finished_at: string | null;
  sent: number | null;
  failed: number | null;
};

const count = <K extends string>(map: Map<K, number>, key: K, by = 1) =>
  map.set(key, (map.get(key) ?? 0) + by);
const pct = (part: number, whole: number) => (whole ? `${Math.round((100 * part) / whole)}%` : '–');
const duration = (t: number) =>
  t < HOUR
    ? `${Math.max(1, Math.round(t / MIN))} min`
    : t < 2 * DAY
      ? `${Math.round((10 * t) / HOUR) / 10} h`
      : `${Math.round(t / DAY)} days`;
const median = (values: number[]) => {
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : ((v[mid - 1] ?? 0) + (v[mid] ?? 0)) / 2;
};

// ---- Charts: SVG stretched to the width, labels in HTML so they stay readable on a phone ----

function niceMax(value: number) {
  if (value <= 1) return 1;
  const p = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 5, 10].map((f) => f * p).find((m) => m >= value)!;
}

function frame(svg: string, n: number, max: number, xLabels: string[], height = 150) {
  const ticks = [max, ...(max % 2 === 0 ? [max / 2] : [])]
    .map((t) => `<span class="tick" style="top:${100 - (100 * t) / max}%">${t}</span>`)
    .join('');
  const grid = [0.5, 1]
    .map(
      (f) =>
        `<line x1="0" x2="${n}" y1="${100 - 100 * f}" y2="${100 - 100 * f}" class="gridline" vector-effect="non-scaling-stroke"/>`,
    )
    .join('');
  return `<div class="chart"><div class="plot" style="height:${height}px">
    <svg viewBox="0 0 ${n} 100" preserveAspectRatio="none" aria-hidden="true">${grid}${svg}
    <line x1="0" x2="${n}" y1="100" y2="100" class="baseline" vector-effect="non-scaling-stroke"/></svg>${ticks}</div>
    <div class="xlabels">${xLabels.map((l) => `<span>${l}</span>`).join('')}</div></div>`;
}

function bars(
  n: number,
  stacks: { cls: string; values: number[] }[],
  titles: string[],
  xLabels: string[],
  height?: number,
) {
  const totals = Array.from({ length: n }, (_, i) =>
    stacks.reduce((sum, s) => sum + (s.values[i] ?? 0), 0),
  );
  const max = niceMax(Math.max(0, ...totals));
  const gap = n > 60 ? 0.08 : 0.16;
  let svg = '';
  for (let i = 0; i < n; i++) {
    let y = 100;
    let rects = '';
    for (const s of stacks) {
      const v = s.values[i] ?? 0;
      if (!v) continue;
      const h = (100 * v) / max;
      y -= h;
      rects += `<rect class="${s.cls}" x="${i + gap}" y="${y}" width="${1 - 2 * gap}" height="${h}"/>`;
    }
    svg += `<g><title>${escapeHtml(titles[i] ?? '')}</title><rect class="hit" x="${i}" y="0" width="1" height="100"/>${rects}</g>`;
  }
  return frame(svg, n, max, xLabels, height);
}

function line(values: number[], titles: string[], xLabels: string[]) {
  const n = values.length;
  const max = niceMax(Math.max(0, ...values));
  const pts = values.map((v, i) => `${i + 0.5},${100 - (100 * v) / max}`);
  const area = `M0.5,100 L${pts.join(' L')} L${n - 0.5},100 Z`;
  const hits = values
    .map(
      (_, i) =>
        `<g><title>${escapeHtml(titles[i] ?? '')}</title><rect class="hit" x="${i}" y="0" width="1" height="100"/></g>`,
    )
    .join('');
  return frame(
    `<path class="area" d="${area}"/><polyline class="line" points="${pts.join(' ')}" vector-effect="non-scaling-stroke"/>${hits}`,
    n,
    max,
    xLabels,
  );
}

const xLabelsFor = (days: string[]) => {
  if (days.length <= 2) return days.map(short);
  const mid = days[Math.floor((days.length - 1) / 2)]!;
  return [short(days[0]!), short(mid), short(days[days.length - 1]!)];
};

// ---- Page ----

const RANGES = { '14': 14, '30': 30, '90': 90, all: 0 } as const;
type Range = keyof typeof RANGES;

function render(range: Range) {
  const rows = db
    .query(
      `SELECT status, source, created_at, confirm_sent_at, confirmed_at, unsubscribed_at,
              lower(substr(email, instr(email, '@') + 1)) AS domain
       FROM subscribers`,
    )
    .all() as Row[];
  const mailings = db
    .query(
      `SELECT m.subject, m.status, m.started_at, m.finished_at,
              SUM(d.status = 'sent') AS sent, SUM(d.status = 'failed') AS failed
       FROM mailings m LEFT JOIN deliveries d ON d.mailing_id = m.id
       WHERE m.status != 'draft' GROUP BY m.id ORDER BY m.id DESC LIMIT 5`,
    )
    .all() as MailingRow[];

  const nowMs = Date.now();
  const today = dayOf(new Date(nowMs).toISOString());
  const since = (iso: string | null, days: number) =>
    !!iso && nowMs - ms(iso) < days * DAY && (days > 1 || dayOf(iso) === today);

  // Totals
  const status = { pending: 0, confirmed: 0, unsubscribed: 0 };
  for (const r of rows) status[r.status]++;
  const signups = rows.length;
  const everConfirmed = rows.filter((r) => r.confirmed_at).length;
  const pending = rows.filter((r) => r.status === 'pending');
  const waitingLong = pending.filter(
    (r) => nowMs - ms(r.confirm_sent_at ?? r.created_at) > 2 * DAY,
  );
  const notSent = pending.filter((r) => !r.confirm_sent_at && nowMs - ms(r.created_at) > 15 * MIN);
  const confirmTimes = rows
    .filter((r) => r.confirmed_at)
    .map((r) => {
      const sent =
        r.confirm_sent_at && r.confirm_sent_at <= r.confirmed_at!
          ? r.confirm_sent_at
          : r.created_at;
      return Math.max(0, ms(r.confirmed_at!) - ms(sent));
    });
  const within = (limit: number) => confirmTimes.filter((t) => t <= limit).length;

  const signups1 = rows.filter((r) => since(r.created_at, 1)).length;
  const signups7 = rows.filter((r) => since(r.created_at, 7)).length;
  const signups30 = rows.filter((r) => since(r.created_at, 30)).length;
  const confirms7 = rows.filter((r) => since(r.confirmed_at, 7)).length;
  const unsubs7 = rows.filter((r) => since(r.unsubscribed_at, 7)).length;

  // Per day
  const signupDay = new Map<string, { confirmed: number; pending: number; unsubscribed: number }>();
  const confirmDay = new Map<string, number>();
  const unsubDay = new Map<string, number>();
  const change = new Map<string, number>(); // change in confirmed subscribers
  const hours = Array.from({ length: 24 }, () => 0);
  for (const r of rows) {
    const d = dayOf(r.created_at);
    const entry = signupDay.get(d) ?? { confirmed: 0, pending: 0, unsubscribed: 0 };
    entry[r.status]++;
    signupDay.set(d, entry);
    const h = Number(hourFormat.format(new Date(r.created_at))) % 24;
    hours[h] = (hours[h] ?? 0) + 1;
    if (r.confirmed_at) {
      count(confirmDay, dayOf(r.confirmed_at));
      count(change, dayOf(r.confirmed_at));
      // Unsubscribed after the latest confirmation: no longer on the list.
      if (r.unsubscribed_at && r.unsubscribed_at > r.confirmed_at)
        count(change, dayOf(r.unsubscribed_at), -1);
    }
    if (r.unsubscribed_at) count(unsubDay, dayOf(r.unsubscribed_at));
  }
  const firstDay = rows.reduce((min, r) => {
    const d = dayOf(r.created_at);
    return d < min ? d : min;
  }, today);
  const span = RANGES[range];
  const start = span ? addDays(today, -(span - 1)) : firstDay;
  const days: string[] = [];
  for (let d = start; d <= today; d = addDays(d, 1)) days.push(d);
  while (days.length < 7) days.unshift(addDays(days[0] ?? today, -1));

  let active = 0;
  for (const [d, v] of change) if (d < days[0]!) active += v;
  const activeSeries = days.map((d) => (active += change.get(d) ?? 0));

  let bestDay = '';
  let bestCount = 0;
  for (const [d, v] of signupDay) {
    const total = v.confirmed + v.pending + v.unsubscribed;
    if (total > bestCount || (total === bestCount && d > bestDay))
      [bestDay, bestCount] = [d, total];
  }

  const signupChart = bars(
    days.length,
    [
      { cls: 'b-confirmed', values: days.map((d) => signupDay.get(d)?.confirmed ?? 0) },
      { cls: 'b-pending', values: days.map((d) => signupDay.get(d)?.pending ?? 0) },
      { cls: 'b-unsub', values: days.map((d) => signupDay.get(d)?.unsubscribed ?? 0) },
    ],
    days.map((d) => {
      const v = signupDay.get(d);
      const total = v ? v.confirmed + v.pending + v.unsubscribed : 0;
      return `${short(d)}: ${total} sign-up${total === 1 ? '' : 's'}${total ? ` (${v!.confirmed} confirmed, ${v!.pending} waiting, ${v!.unsubscribed} unsubscribed)` : ''}`;
    }),
    xLabelsFor(days),
  );
  const activeChart = line(
    activeSeries,
    days.map((d, i) => `${short(d)}: ${activeSeries[i]} subscribers`),
    xLabelsFor(days),
  );
  const hourChart = bars(
    24,
    [{ cls: 'b-confirmed', values: hours }],
    hours.map((v, h) => `${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59: ${v}`),
    ['0:00', '6:00', '12:00', '18:00', '23:00'],
    90,
  );

  // Tables
  const tableDays = [...days].reverse().slice(0, 14);
  const dim = (n: number) => (n ? String(n) : '<span class="muted">·</span>');
  const dayRows = tableDays
    .map((d) => {
      const v = signupDay.get(d);
      const total = v ? v.confirmed + v.pending + v.unsubscribed : 0;
      return `<tr><td>${short(d)}${d === today ? ' <span class="muted">today</span>' : ''}</td><td>${dim(total)}</td><td>${dim(confirmDay.get(d) ?? 0)}</td><td>${dim(unsubDay.get(d) ?? 0)}</td></tr>`;
    })
    .join('');

  const sources = new Map<string, { all: number; confirmed: number }>();
  const kinds = new Map<string, number>();
  for (const r of rows) {
    const s = sources.get(sourceOf(r.source)) ?? { all: 0, confirmed: 0 };
    s.all++;
    if (r.status === 'confirmed') {
      s.confirmed++;
      count(kinds, kindOf(r.domain));
    }
    sources.set(sourceOf(r.source), s);
  }
  const sourceRows = [...sources]
    .sort((a, b) => b[1].all - a[1].all)
    .slice(0, 8)
    .map(
      ([name, s]) =>
        `<tr><td>${escapeHtml(name)}</td><td>${s.all}</td><td>${s.confirmed}</td><td>${pct(s.confirmed, s.all)}</td></tr>`,
    )
    .join('');
  const kindRows = [...kinds]
    .sort((a, b) => b[1] - a[1])
    .map(
      ([name, n]) =>
        `<div class="meter"><span>${name}</span><b>${n} · ${pct(n, status.confirmed)}</b><i style="width:${(100 * n) / Math.max(1, status.confirmed)}%"></i></div>`,
    )
    .join('');
  const mailingRows = mailings
    .map(
      (m) =>
        `<tr><td>${escapeHtml(m.subject)}</td><td>${m.finished_at ? short(dayOf(m.finished_at)) : m.started_at ? `${m.status} since ${short(dayOf(m.started_at))}` : m.status}</td><td>${m.sent ?? 0}</td><td>${m.failed ?? 0}</td></tr>`,
    )
    .join('');

  const rangeLinks = (Object.keys(RANGES) as Range[])
    .map((r) =>
      r === range
        ? `<b>${r === 'all' ? 'All' : `${r} days`}</b>`
        : `<a href="?d=${r}">${r === 'all' ? 'All' : `${r} days`}</a>`,
    )
    .join('');
  const kpi = (value: string | number, label: string, sub = '') =>
    `<div class="kpi"><b>${value}</b><span>${label}</span>${sub ? `<small>${sub}</small>` : ''}</div>`;
  const net = confirms7 - unsubs7;

  return document(
    'ROAR news stats',
    `<div class="card">
      <div class="head"><h1>ROAR news</h1><span class="muted">${timeFormat.format(new Date(nowMs))} Berlin</span></div>
      <div class="kpis">
        ${kpi(status.confirmed, 'subscribers', `${net >= 0 ? '+' : ''}${net} in the last 7 days`)}
        ${kpi(status.pending, 'waiting to confirm', waitingLong.length ? `${waitingLong.length} for more than 2 days` : 'none for more than 2 days')}
        ${kpi(status.unsubscribed, 'unsubscribed', `${unsubs7} in the last 7 days`)}
        ${kpi(signups, 'sign-ups in all', `${signups1} today · ${signups7} in 7 days · ${signups30} in 30 days`)}
        ${kpi(pct(everConfirmed, signups), 'confirmed their address', `${everConfirmed} of ${signups}`)}
        ${kpi(confirmTimes.length ? duration(median(confirmTimes)) : '–', 'median time to confirm', confirmTimes.length ? `${pct(within(HOUR), confirmTimes.length)} within an hour` : '')}
      </div>
      ${notSent.length ? `<p class="warn">${notSent.length} confirmation email${notSent.length === 1 ? ' was' : 's were'} not sent. The mail server refused the address or could not be reached; the reason is in the log (journalctl -u roar-news).</p>` : ''}
    </div>

    <div class="card">
      <nav class="ranges">${rangeLinks}</nav>
      <h2>Sign-ups per day</h2>
      <p class="legend"><i class="b-confirmed"></i>confirmed <i class="b-pending"></i>waiting <i class="b-unsub"></i>unsubscribed later</p>
      ${signupChart}
      <p class="muted">${bestCount ? `Best day so far: ${short(bestDay)} with ${bestCount} sign-up${bestCount === 1 ? '' : 's'}.` : 'No sign-ups yet.'}</p>
      <h2>Subscribers over time</h2>
      ${activeChart}
    </div>

    <div class="card">
      <h2>Last ${tableDays.length} days</h2>
      <table><tr><th>Day</th><th>Sign-ups</th><th>Confirmed</th><th>Unsubscribed</th></tr>${dayRows}</table>
    </div>

    <div class="card">
      <h2>How fast people confirm</h2>
      <div class="kpis small">
        ${kpi(pct(within(5 * MIN), confirmTimes.length), 'within 5 minutes')}
        ${kpi(pct(within(HOUR), confirmTimes.length), 'within an hour')}
        ${kpi(pct(within(DAY), confirmTimes.length), 'within a day')}
        ${kpi(pct(confirmTimes.length - within(DAY), confirmTimes.length), 'later')}
      </div>
      <h2>When people sign up <span class="muted">(hour of day, Berlin time)</span></h2>
      ${hourChart}
    </div>

    <div class="card">
      <h2>Where they sign up</h2>
      <table><tr><th>Form</th><th>Sign-ups</th><th>Confirmed</th><th>Rate</th></tr>${sourceRows || '<tr><td colspan="4" class="muted">No sign-ups yet.</td></tr>'}</table>
      <h2 style="margin-top:1.5rem">Kinds of address <span class="muted">(subscribers, from the domain; approximate)</span></h2>
      ${kindRows || '<p class="muted">No subscribers yet.</p>'}
    </div>

    <div class="card">
      <h2>Mailings</h2>
      ${mailingRows ? `<table><tr><th>Subject</th><th>Date</th><th>Sent</th><th>Failed</th></tr>${mailingRows}</table>` : '<p class="muted">No mailing sent yet.</p>'}
    </div>
    <p class="muted">Counts only, no addresses. Updated at most once a minute.</p>`,
    false,
    statsCss,
  );
}

const statsCss = `
.head { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; flex-wrap: wrap; margin-bottom: 1rem; }
.head h1 { margin: 0; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(9.5rem, 1fr)); gap: .6rem; }
.kpi { background: var(--bg); border-radius: 12px; padding: .75rem .85rem; }
.kpi b { display: block; font-size: 1.9rem; line-height: 1.1; font-variant-numeric: tabular-nums; }
.kpi span { display: block; font-weight: 600; font-size: .9rem; }
.kpi small { display: block; color: var(--muted); font-size: .78rem; margin-top: .2rem; }
.kpis.small .kpi b { font-size: 1.35rem; }
.kpis.small { margin-bottom: 1.5rem; }
.warn { margin: 1rem 0 0; color: var(--err); font-weight: 600; }
.ranges { display: flex; gap: .4rem; flex-wrap: wrap; margin-bottom: 1.25rem; font-size: .9rem; }
.ranges a, .ranges b { padding: .3rem .75rem; border-radius: 999px; border: 1px solid var(--line); text-decoration: none; }
.ranges b { background: var(--accent); color: #061220; border-color: var(--accent); }
h2 .muted { font-weight: 400; font-size: .85rem; }
.chart { margin: .25rem 0 1rem; }
.plot { position: relative; margin: .6rem 0 0 2.1rem; }
.plot svg { display: block; width: 100%; height: 100%; overflow: visible; }
.tick { position: absolute; left: -2.1rem; width: 1.8rem; text-align: right; transform: translateY(-50%); font-size: .72rem; color: var(--muted); font-variant-numeric: tabular-nums; }
.xlabels { display: flex; justify-content: space-between; margin-left: 2.1rem; font-size: .72rem; color: var(--muted); padding-top: .3rem; }
.gridline { stroke: var(--line); stroke-width: 1; }
.baseline { stroke: var(--muted); stroke-width: 1; opacity: .6; }
.hit { fill: transparent; }
g:hover .hit { fill: var(--line); opacity: .5; }
.b-confirmed { fill: var(--accent); background: var(--accent); }
.b-pending { fill: var(--muted); opacity: .55; background: var(--muted); }
.b-unsub { fill: var(--err); opacity: .65; background: var(--err); }
.legend { font-size: .82rem; color: var(--muted); margin: -.5rem 0 .25rem; }
.legend i { display: inline-block; width: .7rem; height: .7rem; border-radius: 3px; margin: 0 .3rem 0 .6rem; vertical-align: -.05rem; }
.legend i:first-child { margin-left: 0; }
.line { fill: none; stroke: var(--accent); stroke-width: 2.5; stroke-linejoin: round; }
.area { fill: var(--accent); opacity: .18; }
td, th { font-variant-numeric: tabular-nums; }
.meter { position: relative; display: flex; justify-content: space-between; gap: 1rem; padding: .45rem .6rem; margin-bottom: .4rem; border-radius: 8px; background: var(--bg); overflow: hidden; font-size: .9rem; }
.meter span, .meter b { position: relative; z-index: 1; }
.meter i { position: absolute; inset: 0 auto 0 0; background: var(--accent); opacity: .35; }
@media (max-width: 32rem) {
  .wrap { padding: 1rem .6rem; }
  .card { padding: 1.1rem; border-radius: 14px; }
  .kpi b { font-size: 1.55rem; }
}
`;

// Cached per range for a minute, so reloading the page costs nothing.
const cache = new Map<Range, { at: number; body: string }>();

/** The whole stats page as HTML. `top` goes above the first card (the internal pages' menu). */
export function statsPage(url: URL, top = '') {
  const asked = url.searchParams.get('d') ?? '30';
  const range: Range = Object.hasOwn(RANGES, asked) ? (asked as Range) : '30';
  let entry = cache.get(range);
  if (!entry || Date.now() - entry.at > MIN) {
    entry = { at: Date.now(), body: render(range) };
    cache.set(range, entry);
  }
  return top ? entry.body.replace('<main class="wrap">', `<main class="wrap">${top}`) : entry.body;
}

export function statsResponse(url: URL) {
  return html(statsPage(url), 200, { 'X-Robots-Tag': 'noindex, nofollow' });
}
