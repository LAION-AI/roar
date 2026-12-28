// /internal/mail/bulk: write a bulk email (bulk.ts), fill in the fields of each email, see how each
// one will read, send them, and follow what went out. The part of the page that changes while
// typing is the script below; the server checks everything again before anything is sent.
import { randomBytes } from 'node:crypto';
import { conference } from '../../../src/data/conference';
import {
  bulkById,
  bulkByKey,
  bulkProblems,
  deleteBulkDraft,
  FIELD,
  fill,
  isBusy,
  listBulk,
  MAX_BULK,
  minutesFor,
  readRows,
  restAsDraft,
  saveBulk,
  startBulk,
  stopBulk,
  unsent,
  type Bulk,
  type BulkContent,
  type BulkRow,
} from './bulk';
import { getSettings } from './db';
import { escapeHtml } from './mail';
import {
  boxAddress,
  mailByMessageId,
  MAX_FILES_SIZE,
  parseAddresses,
  sendById,
  type DraftFile,
  type Outgoing,
} from './mailbox';
import { keptFiles, log, notFound, redirect, shortWhen, size, when, type View } from './mailpages';
import type { Person } from './people';

const count = (n: number) => `${n} ${n === 1 ? 'email' : 'emails'}`;
const newKey = () => randomBytes(16).toString('base64url');
const START = {
  subject: '',
  text: `Dear <RECIPIENT>,\n\n\n\nKind regards,\n\nOrganizers of ${conference.name}`,
};

// ---- Writing one ----

function editPage(
  b: BulkContent & { key: string; id?: number; by?: string; updated_at?: string },
  extra: { flash?: View['flash']; status?: number; problems?: string[] } = {},
): View {
  const rate = Math.min(Math.max(Number(getSettings().rate_per_minute) || 10, 1), 120);
  const done = b.id ? [] : listBulk('done');
  return {
    title: 'Bulk email',
    status: extra.status,
    flash: extra.flash,
    body: `<p style="margin:0 0 1rem"><a href="/internal/mail${b.id ? '?box=drafts' : ''}">← ${b.id ? 'Drafts' : 'Mail'}</a></p>
    <form method="post" action="/internal/mail/bulk" enctype="multipart/form-data" class="write" id="bulk" data-max="${MAX_BULK}" data-rate="${rate}">
      <input type="hidden" name="key" value="${escapeHtml(b.key)}">
      <input type="hidden" name="rows" value="${escapeHtml(JSON.stringify(b.rows))}">
      <div class="card"><h1>Bulk email</h1>
        <p class="muted">${b.id ? `Draft by ${escapeHtml(b.by ?? '')}, ${escapeHtml(when(b.updated_at!))}. Not sent yet. ` : ''}One text, sent as a separate email to each person. Nobody sees who else got it.</p>
        <ul class="problems flash err"${extra.problems?.length ? '' : ' hidden'}>${(extra.problems ?? []).map((p) => `<li>${escapeHtml(p)}</li>`).join('')}</ul>
        <label>Subject<input name="subject" value="${escapeHtml(b.subject)}" maxlength="500"></label>
        <label>Text<textarea name="text" maxlength="300000">${escapeHtml(b.text)}</textarea></label>
        <p class="muted hint">Where the emails differ, write a word in angle brackets, such as <code>&lt;RECIPIENT&gt;</code> or <code>&lt;TOPIC&gt;</code>, in the text or the subject. Each one becomes a field in every email below.</p>
      </div>
      <div class="card"><h2>Emails</h2>
        <noscript><p class="flash err">This page needs JavaScript.</p></noscript>
        <div id="emails"></div>
        <div class="actions"><button type="button" class="secondary" id="add">Add an email</button></div>
        <p class="muted hint" id="paste-hint"></p>
      </div>
      <div class="card"><div class="mailhead"><h2>Preview</h2><div class="turn"><button type="button" class="take" id="before" aria-label="Email before">←</button> <span id="which"></span> <button type="button" class="take" id="after" aria-label="Next email">→</button></div></div>
        <p class="pv-line"><small>To</small> <span id="pv-to"></span></p>
        <p class="pv-line"><small>Subject</small> <b id="pv-subject"></b></p>
        <div class="mailtext" id="pv-text"></div>
      </div>
      <div class="card">
        ${b.files.map((f, i) => `<label class="check"><input type="checkbox" name="keep" value="${i}" checked> Attach ${escapeHtml(f.name)} (${size(f.size)})</label>`).join('')}
        <label>${b.files.length ? 'More attachments' : 'Attachments'}<span>optional, the same in every email, ${MAX_FILES_SIZE / 1024 / 1024} MB in total</span><input type="file" name="files" multiple></label>
        <div class="actions"><button type="submit" name="do" value="send" id="send">Send</button><button class="secondary" type="submit" name="do" value="draft">Save as draft</button>${b.id ? '<button class="danger" type="submit" name="do" value="delete">Delete draft</button>' : ''}</div>
        <p class="muted hint">Goes out from ${escapeHtml(boxAddress())} as "${escapeHtml(getSettings().box_name)}", ${rate} a minute so that mail servers do not take it for spam. Each email appears under Sent.</p>
      </div>
    </form>
    ${done.length ? `<div class="card"><h2>Sent before</h2><ul class="mails">${done.map(bulkItem).join('')}</ul></div>` : ''}
    <script src="/internal/bulk.js" defer></script>`,
  };
}

/** A bulk email in a list: under Drafts until it is done, then below the empty form. */
export function bulkItem(b: Bulk) {
  const sent = b.rows.filter((r) => r.state === 'sent').length;
  const note =
    b.state === 'draft'
      ? `bulk email, written by ${b.by}, not sent`
      : b.state === 'sending'
        ? `bulk email, sending: ${sent} of ${b.rows.length} sent`
        : `bulk email by ${b.by}: ${sent} of ${b.rows.length} sent${b.state === 'stopped' ? ', stopped' : ''}`;
  return `<li><a href="/internal/mail/bulk/${b.id}">
      <span class="who">${count(b.rows.length)}</span>
      <span class="line"><span class="subj">${escapeHtml(b.subject || '(no subject)')}</span></span>
      <time>${escapeHtml(shortWhen(b.updated_at))}</time>
      <span class="note">${escapeHtml(note)}</span>
    </a></li>`;
}

// ---- What went out ----

function rowItem(b: Bulk, r: BulkRow, i: number) {
  const send = r.send ? sendById(r.send) : null;
  const copy = send ? mailByMessageId(send.message_id) : null;
  const words: Record<BulkRow['state'], string> = {
    waiting: b.state === 'sending' ? 'waiting' : 'not sent',
    sending: 'sending now…',
    sent: `sent${send?.sent_at ? `, ${shortWhen(send.sent_at)}` : ''}`,
    failed: `not sent: ${r.error}`,
    unclear: `unclear: ${r.error}`,
    moved: `not sent, moved to a new draft${r.error ? ` (${r.error})` : ''}`,
  };
  const subject = escapeHtml(fill(b.subject, r.values));
  const inner = `<span class="who">${escapeHtml(r.to)}</span>
      <span class="line"><span class="subj">${subject}</span></span>
      <span class="state">Email ${i + 1}</span>
      <span class="note">${r.state === 'sent' ? '✓ ' : ''}${escapeHtml(words[r.state])}</span>`;
  return `<li class="${r.state}">${copy ? `<a href="/internal/mail/${copy.id}">${inner}</a>` : `<div>${inner}</div>`}</li>`;
}

function resultPage(b: Bulk): View {
  const sent = b.rows.filter((r) => r.state === 'sent').length;
  const waiting = b.rows.filter((r) => r.state === 'waiting').length;
  const left = unsent(b).length;
  const busy = b.state === 'sending' || isBusy(b);
  const button = (what: string, label: string, kind = '', ask = '') =>
    `<form method="post" action="/internal/mail/bulk/${b.id}/${what}"${ask ? ` data-confirm="${escapeHtml(ask)}"` : ''}><button${kind ? ` class="${kind}"` : ''} type="submit">${label}</button></form>`;
  const state =
    b.state === 'sending'
      ? `Sending: ${sent} of ${b.rows.length} sent, about ${minutesFor(waiting)} ${minutesFor(waiting) === 1 ? 'minute' : 'minutes'} left. You can close this page; it goes on.`
      : busy
        ? 'Stopping after the email that is going out right now.'
        : `${sent} of ${count(b.rows.length)} sent.${b.note ? ` ${b.note}` : ''}`;
  const buttons = busy
    ? b.state === 'sending'
      ? button('stop', 'Stop', 'danger')
      : ''
    : [
        b.state === 'stopped' && waiting
          ? button(
              'continue',
              `Send the other ${waiting}`,
              '',
              `Send ${count(waiting)} now? They go out exactly as listed here.`,
            )
          : '',
        left ? button('rest', `Edit the ${left} not sent`, 'secondary') : '',
      ].join('');
  return {
    title: 'Bulk email',
    body: `<p style="margin:0 0 1rem"><a href="/internal/mail?box=sent">← Sent</a></p>
    <div class="card"${busy ? ' data-refresh' : ''}>
      <h1>${escapeHtml(b.subject || 'Bulk email')}</h1>
      <p class="flash ${!busy && left ? 'err' : 'ok'}" role="status">${escapeHtml(state)}</p>
      ${busy ? `<progress max="${b.rows.length}" value="${sent}" aria-label="Emails sent"></progress>` : ''}
      ${buttons ? `<div class="actions bulk-actions">${buttons}</div>` : ''}
      <ul class="mails results">${b.rows.map((r, i) => rowItem(b, r, i)).join('')}</ul>
      <p class="muted hint">By ${escapeHtml(b.by)}${b.started_at ? `, ${escapeHtml(when(b.started_at))}` : ''}. <a href="/internal/mail/bulk">Write another bulk email</a></p>
    </div>
    <script src="/internal/bulk.js" defer></script>`,
  };
}

// ---- Requests (admins; checked in internal.ts) ----

/** An email written the ordinary way becomes a bulk email: one line for each address. */
export function bulkFrom(o: Outgoing, by: string) {
  const people = parseAddresses(`${o.to}, ${o.cc}`);
  const rows: BulkContent['rows'] =
    'list' in people
      ? people.list.map((a) => {
          const values: Record<string, string> = a.name ? { RECIPIENT: a.name } : {};
          return { to: a.address, values };
        })
      : [{ to: o.to, values: {} }];
  return saveBulk({ subject: o.subject, text: o.text, files: o.files, rows }, by, newKey());
}

async function handleBulk(req: Request, me: Person): Promise<View | Response> {
  const form = await req.formData().catch(() => null);
  if (!form)
    return { ...notFound('The form did not arrive in full. Go back and try again.'), status: 400 };
  const value = (name: string) => {
    const v = form.get(name);
    return typeof v === 'string' ? v.replace(/\r\n?/g, '\n') : '';
  };
  const by = me.username.toLowerCase();
  const key = /^[A-Za-z0-9_:-]{20,60}$/.test(value('key')) ? value('key') : newKey();
  const stored = bulkByKey(key);
  if (stored && stored.state !== 'draft') return redirect(`/internal/mail/bulk/${stored.id}`);
  const what = value('do');
  if (what === 'delete') {
    if (stored) deleteBulkDraft(stored.id);
    return redirect('/internal/mail?box=drafts');
  }
  const files: DraftFile[] = await keptFiles(form, stored?.files ?? []);
  const content: BulkContent = {
    subject: value('subject'),
    text: value('text'),
    rows: readRows(value('rows')),
    files,
  };
  const tooLarge = files.reduce((n, f) => n + f.size, 0) > MAX_FILES_SIZE;
  const b = saveBulk(tooLarge ? { ...content, files: stored?.files ?? [] } : content, by, key);
  if (b.state !== 'draft') return redirect(`/internal/mail/bulk/${b.id}`);
  if (tooLarge)
    return editPage(b, {
      status: 413,
      flash: {
        ok: false,
        text: `Attachments can be ${MAX_FILES_SIZE / 1024 / 1024} MB in total. The rest is saved as a draft, without the new files.`,
      },
    });
  if (what !== 'send') {
    log(me.username, 'saves bulk draft', b.id);
    return redirect(`/internal/mail/bulk/${b.id}?saved=1`);
  }
  const problems = bulkProblems(b);
  if (problems.length)
    return editPage(b, {
      status: 400,
      problems,
      flash: { ok: false, text: 'Nothing was sent yet. Everything is saved as this draft.' },
    });
  startBulk(b.id, by);
  return redirect(`/internal/mail/bulk/${b.id}`);
}

export async function bulkFetch(
  req: Request,
  url: URL,
  rest: string, // what follows /internal/mail/bulk
  me: Person,
): Promise<View | Response> {
  const post = req.method === 'POST';
  if (!rest)
    return post ? handleBulk(req, me) : editPage({ ...START, rows: [], files: [], key: newKey() });
  const [, id, what] = /^\/(\d+)(?:\/(stop|continue|rest))?$/.exec(rest) ?? [];
  const b = id ? bulkById(Number(id)) : null;
  if (!b) return notFound('This bulk email is not here any more. It may have been deleted.');
  const by = me.username.toLowerCase();
  if (what) {
    if (!post) return redirect(`/internal/mail/bulk/${b.id}`);
    if (what === 'stop') stopBulk(b.id, by);
    else if (what === 'continue' && b.state === 'stopped') startBulk(b.id, by);
    else if (what === 'rest') {
      const draft = restAsDraft(b, by);
      if (draft) return redirect(`/internal/mail/bulk/${draft.id}`);
    }
    return redirect(`/internal/mail/bulk/${b.id}`);
  }
  if (b.state !== 'draft') return resultPage(b);
  return editPage(b, {
    flash: url.searchParams.has('saved') ? { ok: true, text: 'Saved as a draft.' } : undefined,
  });
}

export const bulkCss = `
.hint { font-size: .88rem; margin: .7rem 0 0; }
.hint code { font-size: .95em; }
.problems { padding-left: 2rem; }
.email { border: 1px solid var(--line); border-radius: 12px; margin: 0 0 .8rem; padding: .3rem .9rem .8rem; min-width: 0; }
.email.now { border-color: var(--accent); }
.email.wrong { border-color: var(--err); }
.email legend { padding: 0 .4rem; font-weight: 700; max-width: 100%; overflow-wrap: anywhere; }
.email legend span { font-weight: 500; color: var(--muted); }
.email .boxes { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(13rem, 100%), 1fr)); gap: 0 1rem; }
.email label { margin: 0 0 .5rem; min-width: 0; }
.write .email textarea { min-height: 0; height: auto; field-sizing: content; max-height: 14rem; resize: vertical; }
.turn { flex: 0 0 auto !important; white-space: nowrap; }
.pv-line { margin: 0 0 .3rem; overflow-wrap: anywhere; }
.pv-line small { display: inline-block; min-width: 4rem; color: var(--muted); }
#pv-text { margin-top: .8rem; padding-top: .8rem; border-top: 1px solid var(--line); min-height: 6rem; }
.mail-gap { background: color-mix(in srgb, var(--err) 22%, transparent); color: inherit; outline: 1px solid var(--err); border-radius: 4px; padding: 0 .25rem; }
.mail-in { background: color-mix(in srgb, var(--accent) 35%, transparent); color: inherit; border-radius: 4px; padding: 0 .1rem; }
.bulk-actions { margin-bottom: 1rem; }
.bulk-actions form { margin: 0; }
progress { width: 100%; height: .7rem; margin: 0 0 1rem; accent-color: var(--accent); }
.results li > div { display: grid; grid-template-columns: minmax(8rem, 16rem) 1fr auto; gap: .1rem 1rem; padding: .6rem 0; }
.results a { grid-template-columns: minmax(8rem, 16rem) 1fr auto; }
.results .state { color: var(--muted); font-size: .85rem; white-space: nowrap; }
.results li.failed .note, .results li.unclear .note { color: var(--err); font-weight: 600; }
@media (max-width: 40rem) { .results li > div, .results a { grid-template-columns: 1fr auto; } }
`;

// ---- The script of the page ----

export const bulkScript = `(() => {
  const FIELD = new RegExp(${JSON.stringify(FIELD.source)}, 'gu');
  const nameOf = (s) => s.trim().replace(/\\s+/g, ' ').toUpperCase();
  const $ = (id) => document.getElementById(id);

  // The page of one that is going out shows what has been sent so far.
  if (document.querySelector('[data-refresh]')) setTimeout(() => location.reload(), 3000);

  // An ordinary email: a field that nobody filled in is probably a mistake.
  for (const form of document.querySelectorAll('form.write:not(#bulk)'))
    form.addEventListener('submit', (event) => {
      if (!event.submitter || event.submitter.value !== 'send') return;
      const found = (form.elements.subject.value + '\\n' + form.elements.text.value).match(/<\\p{Lu}[\\p{Lu}\\p{N} _-]*>/u);
      if (found && !confirm('The email still says ' + found[0] + '. Send it like that?' + (form.querySelector('[value=bulk]') ? '\\n\\nTo fill it in for each of several people, use "Make it a bulk email".' : ''))) event.preventDefault();
    });

  const form = $('bulk');
  if (!form) return;
  const { subject, text, rows: hidden } = form.elements;
  const max = Number(form.dataset.max);
  const list = $('emails');
  const el = (tag, props, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
  let rows = JSON.parse(hidden.value);
  if (!rows.length) rows = [{ to: '', values: {} }];
  let fields = [];
  let current = 0;
  let changed = false;

  const findFields = () => [...new Set([...(text.value + '\\n' + subject.value).matchAll(FIELD)].map((m) => nameOf(m[1])))];
  const isEmpty = (r) => !r.to.trim() && !fields.some((f) => (r.values[f] || '').trim());
  const addressIn = (s) => (s.match(/[^\\s<>,;"]+@[^\\s<>,;"]+/) || [''])[0];

  // "Dana Lee <dana@…>" also says who the recipient is.
  const takeName = (r) => {
    const m = /^\\s*"?([^"<>@]+?)"?\\s*<[^<>]+@[^<>]+>\\s*$/.exec(r.to);
    const f = ['RECIPIENT', 'NAME'].find((x) => fields.includes(x));
    if (m && f && !(r.values[f] || '').trim()) { r.values[f] = m[1]; return true; }
    return false;
  };

  const title = (r) => fields.map((f) => (r.values[f] || '').trim().replace(/\\s+/g, ' ').slice(0, 60) || '<' + f + '>').map((x) => ' – ' + x).join('');

  function fillInto(target, template, values) {
    target.replaceChildren();
    let at = 0;
    for (const m of template.matchAll(FIELD)) {
      target.append(template.slice(at, m.index));
      const v = (values[nameOf(m[1])] || '').trim();
      target.append(el('mark', { className: v ? 'mail-in' : 'mail-gap', textContent: v || m[0] }));
      at = m.index + m[0].length;
    }
    target.append(template.slice(at));
  }
  function preview() {
    current = Math.min(Math.max(current, 0), rows.length - 1);
    const r = rows[current];
    $('which').textContent = 'Email ' + (current + 1) + ' of ' + rows.length;
    $('before').disabled = current === 0;
    $('after').disabled = current === rows.length - 1;
    $('pv-to').textContent = r.to.trim() || '(no address yet)';
    fillInto($('pv-subject'), subject.value || '(no subject yet)', r.values);
    fillInto($('pv-text'), text.value, r.values);
    [...list.children].forEach((c, i) => c.classList.toggle('now', i === current && rows.length > 1));
    const n = rows.filter((x) => !isEmpty(x)).length;
    $('send').textContent = n === 1 ? 'Send 1 email' : 'Send ' + n + ' emails';
  }
  const show = (i) => { current = i; preview(); };

  function draw(focus) {
    list.replaceChildren(...rows.map((r, i) => {
      const legend = el('span', { textContent: title(r) });
      const input = (label, value, set, props) => {
        const box = el(props.tag, { value, ...props.also });
        box.addEventListener('input', () => { set(box.value); changed = true; legend.textContent = title(r); show(i); card.classList.remove('wrong'); });
        box.addEventListener('focus', () => show(i));
        box.addEventListener('paste', (event) => paste(event, i, props.column));
        return el('label', {}, label, box);
      };
      const to = input('Email address', r.to, (v) => (r.to = v), { tag: 'input', column: 0, also: { type: 'text', inputMode: 'email', autocomplete: 'off', autocapitalize: 'none', spellcheck: false, placeholder: 'name@university.edu', maxLength: 500 } });
      const box = to.querySelector('input');
      box.addEventListener('change', () => {
        if (!takeName(r)) return;
        // Only the values change, so the cursor stays where it went.
        [...boxes.querySelectorAll('textarea')].forEach((t, k) => (t.value = r.values[fields[k]] || ''));
        legend.textContent = title(r);
        preview();
      });
      // Enter would send; here it only means "done with this field".
      box.addEventListener('keydown', (event) => { if (event.key === 'Enter') event.preventDefault(); });
      const boxes = el('div', { className: 'boxes' }, to, ...fields.map((f, k) => input(f, r.values[f] || '', (v) => (r.values[f] = v), { tag: 'textarea', column: k + 1, also: { rows: 1, maxLength: 5000 } })));
      const remove = el('button', { type: 'button', className: 'take link', textContent: 'Remove' });
      remove.setAttribute('aria-label', 'Remove email ' + (i + 1));
      remove.addEventListener('click', () => {
        if (!isEmpty(r) && !confirm('Remove email ' + (i + 1) + (r.to ? ' to ' + r.to : '') + '?')) return;
        rows.splice(i, 1);
        if (!rows.length) rows.push({ to: '', values: {} });
        changed = true;
        draw();
      });
      const card = el('fieldset', { className: 'email' }, el('legend', {}, 'Email ' + (i + 1), legend), boxes, remove);
      return card;
    }));
    $('add').disabled = rows.length >= max;
    $('paste-hint').textContent = 'You can also paste rows from a spreadsheet into an "Email address" field, with the columns ' + ['Email address', ...fields].join(', ') + '. At most ' + max + ' emails at once.';
    preview();
    if (focus !== undefined) { const box = list.children[focus] && list.children[focus].querySelector('input, textarea'); if (box) box.focus(); }
  }

  // Cells copied from a spreadsheet: tabs between columns, quotes around cells with line breaks.
  function cells(s) {
    const out = [[]];
    let cell = '', quoted = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (quoted) { if (c === '"' && s[i + 1] === '"') { cell += c; i++; } else if (c === '"') quoted = false; else cell += c; }
      else if (c === '"' && !cell) quoted = true;
      else if (c === '\\t') { out.at(-1).push(cell); cell = ''; }
      else if (c === '\\n') { out.at(-1).push(cell); cell = ''; out.push([]); }
      else cell += c;
    }
    out.at(-1).push(cell);
    return out.filter((r) => r.some((x) => x.trim()));
  }
  function paste(event, i, column) {
    const s = (event.clipboardData.getData('text/plain') || '').replace(/\\r\\n?/g, '\\n');
    let table = null;
    if (s.includes('\\t')) table = cells(s);
    else if (column === 0) {
      // Several addresses, one below the other or with commas: one email for each.
      const parts = s.split(/\\n/).flatMap((l) => { const p = l.split(/[,;]/); return p.every((x) => x.includes('@') || !x.trim()) ? p : [l]; }).filter((x) => x.trim());
      if (parts.length > 1) table = parts.map((x) => [x.trim()]);
    }
    if (!table || !table.length) return;
    event.preventDefault();
    if (column === 0 && table.length > 1 && !table[0][0].includes('@') && table[1][0].includes('@')) table.shift(); // headings
    const over = rows.length > i ? Math.max(0, i + table.length - max) : 0;
    table.slice(0, table.length - over).forEach((line, k) => {
      // Existing lines below are kept: new ones go in between unless the next is empty.
      if (k && (!rows[i + k] || !isEmpty(rows[i + k]))) rows.splice(i + k, 0, { to: '', values: {} });
      const r = rows[i + k];
      line.forEach((value, c) => {
        if (column + c === 0) r.to = value.trim();
        else if (fields[column + c - 1]) r.values[fields[column + c - 1]] = value.trim();
      });
      takeName(r);
    });
    changed = true;
    if (rows.length > max) rows.length = max;
    if (over) alert('At most ' + max + ' emails at once. The last ' + over + ' pasted lines were left out.');
    current = i;
    draw(i);
  }

  const template = () => {
    changed = true;
    const next = findFields();
    if (next.join('\\n') !== fields.join('\\n')) { fields = next; draw(); } else preview();
  };
  subject.addEventListener('input', template);
  text.addEventListener('input', template);
  subject.addEventListener('keydown', (event) => { if (event.key === 'Enter') event.preventDefault(); });
  $('add').addEventListener('click', () => { rows.push({ to: '', values: {} }); current = rows.length - 1; changed = true; draw(rows.length - 1); });
  $('before').addEventListener('click', () => show(current - 1));
  $('after').addEventListener('click', () => show(current + 1));

  const problems = form.querySelector('.problems');
  form.addEventListener('submit', (event) => {
    const what = event.submitter ? event.submitter.value : '';
    if (what === 'delete' && !confirm('Delete this draft?')) return event.preventDefault();
    if (what === 'send') {
      const wrong = [];
      if (!subject.value.trim()) wrong.push('Write a subject.');
      if (!text.value.trim()) wrong.push('Write the text.');
      const used = rows.map((r, i) => ({ r, i })).filter((x) => !isEmpty(x.r));
      if (!used.length) wrong.push('Add at least one email.');
      let first = null;
      for (const { r, i } of used) {
        const missing = fields.filter((f) => !(r.values[f] || '').trim()).map((f) => '<' + f + '>');
        if (!addressIn(r.to)) missing.unshift('the email address');
        list.children[i].classList.toggle('wrong', missing.length > 0);
        if (missing.length) { wrong.push('Email ' + (i + 1) + ': fill in ' + missing.join(', ') + '.'); first = first ?? i; }
      }
      problems.replaceChildren(...wrong.map((w) => el('li', { textContent: w })));
      problems.hidden = !wrong.length;
      if (wrong.length) {
        event.preventDefault();
        if (first !== null) show(first);
        return problems.scrollIntoView({ block: 'center' });
      }
      const to = used.map((x) => addressIn(x.r.to));
      const twice = [...new Set(to.filter((a, i) => to.findIndex((b) => b.toLowerCase() === a.toLowerCase()) !== i))];
      const minutes = Math.ceil(to.length / Number(form.dataset.rate));
      if (!confirm('Send ' + (to.length === 1 ? '1 email' : to.length + ' separate emails') + ' now?\\n\\n' + to.slice(0, 12).join('\\n') + (to.length > 12 ? '\\nand ' + (to.length - 12) + ' more' : '') + (twice.length ? '\\n\\nMore than one email goes to: ' + twice.join(', ') : '') + (minutes > 1 ? '\\n\\nThis takes about ' + minutes + ' minutes.' : ''))) return event.preventDefault();
    }
    hidden.value = JSON.stringify(rows);
    changed = false;
  });
  addEventListener('beforeunload', (event) => { if (changed) event.preventDefault(); });

  fields = findFields();
  draw();
})();
`;
