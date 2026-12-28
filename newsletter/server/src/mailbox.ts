// The shared mailbox (roar@laion.ai): a local copy of it, and sending from it.
//
// The mail server stays the real mailbox: other mail apps keep working, and what is read, answered
// or sent here shows up there. One IMAP connection copies the inbox, the sent emails and the spam
// folder into news.db (new mail at once through IDLE, everything else every minute), so the pages
// can list, search and show conversations quickly. Attachments are not copied; they are fetched
// when someone opens one. An email sent here goes out through the mail server with the mailbox's
// own login, and a copy is put into its Sent folder.
//
// Who may use it is decided in internal.ts (admins) and mailpages.ts (an admin's mail key).
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { createHash, randomUUID } from 'node:crypto';
import PostalMime, { addressParser, type Address, type Email } from 'postal-mime';
import { db, getSettings, now, saveSettings, type Settings } from './db';
import { createTransport, normalizeEmail, smtpError } from './mail';
import { notifyAdmins } from './notify';

const log = (...args: unknown[]) => console.log(new Date().toISOString(), 'mailbox:', ...args);

db.exec(`
  CREATE TABLE IF NOT EXISTS mail_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    box TEXT NOT NULL CHECK (box IN ('inbox', 'sent', 'spam')),
    uidvalidity TEXT NOT NULL,
    uid INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    thread TEXT NOT NULL,
    refs TEXT NOT NULL,
    subject TEXT NOT NULL,
    from_name TEXT NOT NULL,
    from_address TEXT NOT NULL,
    reply_to TEXT NOT NULL,
    to_list TEXT NOT NULL,
    cc_list TEXT NOT NULL,
    date TEXT NOT NULL,
    text TEXT NOT NULL,
    html TEXT NOT NULL,
    files TEXT NOT NULL,
    seen INTEGER NOT NULL,
    answered INTEGER NOT NULL,
    UNIQUE (box, uidvalidity, uid)
  );
  CREATE INDEX IF NOT EXISTS mail_messages_thread ON mail_messages (thread);
  CREATE INDEX IF NOT EXISTS mail_messages_message_id ON mail_messages (message_id);
  CREATE TABLE IF NOT EXISTS mail_sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE,
    message_id TEXT NOT NULL,
    answers TEXT,
    by TEXT NOT NULL,
    agent INTEGER NOT NULL,
    recipients TEXT NOT NULL,
    refused TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    sent_at TEXT,
    raw BLOB
  );
  CREATE INDEX IF NOT EXISTS mail_sends_message_id ON mail_sends (message_id);
  CREATE INDEX IF NOT EXISTS mail_sends_answers ON mail_sends (answers);
  CREATE TABLE IF NOT EXISTS mail_drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    by TEXT NOT NULL,
    agent INTEGER NOT NULL,
    to_text TEXT NOT NULL,
    cc_text TEXT NOT NULL,
    subject TEXT NOT NULL,
    text TEXT NOT NULL,
    answers TEXT,
    quote INTEGER NOT NULL,
    files TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mail_bulk (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE,
    by TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('draft', 'sending', 'stopped', 'done')),
    subject TEXT NOT NULL,
    text TEXT NOT NULL,
    rows TEXT NOT NULL,
    files TEXT NOT NULL,
    note TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT
  );
  CREATE TABLE IF NOT EXISTS mail_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

export type Box = 'inbox' | 'sent' | 'spam';
export type Addr = { name: string; address: string };
export type FileInfo = { index: number; name: string; type: string; size: number };
export type Mail = {
  id: number;
  box: Box;
  uid: number;
  message_id: string;
  thread: string;
  refs: string[];
  subject: string;
  from: Addr;
  replyTo: Addr[];
  to: Addr[];
  cc: Addr[];
  date: string;
  text: string;
  html: string;
  files: FileInfo[];
  seen: boolean;
  answered: boolean;
};
/** Who sent something from here: a person, or their agent. */
export type Sender = { name: string; agent: boolean };
export type SendRecord = {
  id: number;
  message_id: string;
  by: string;
  agent: number;
  recipients: string;
  refused: string;
  sent_at: string | null;
};
export type DraftFile = { name: string; type: string; size: number; base64: string };
export type Draft = {
  id: number;
  by: string;
  agent: boolean;
  to: string;
  cc: string;
  subject: string;
  text: string;
  answers: string | null; // the Message-ID of the email it answers
  quote: boolean;
  files: DraftFile[];
  updated_at: string;
};

const MB = 1024 * 1024;
const MAX_SOURCE = 40 * MB;
const MAX_TEXT = 300_000;
const MAX_HTML = 2 * MB;
export const MAX_FILES_SIZE = 12 * MB; // attachments of one email sent from here
export const MAX_RECIPIENTS = 20;

export const boxAddress = () => getSettings().box_address.toLowerCase();
export const configured = (s: Settings = getSettings()) => !!(s.box_address && s.box_pass);

// ---- Reading the local copy ----

type Row = Record<string, string | number>;
const fromRow = (r: Row | null): Mail | null =>
  r
    ? {
        id: Number(r.id),
        box: r.box as Box,
        uid: Number(r.uid),
        message_id: String(r.message_id),
        thread: String(r.thread),
        refs: JSON.parse(String(r.refs)) as string[],
        subject: String(r.subject),
        from: { name: String(r.from_name), address: String(r.from_address) },
        replyTo: JSON.parse(String(r.reply_to)) as Addr[],
        to: JSON.parse(String(r.to_list)) as Addr[],
        cc: JSON.parse(String(r.cc_list)) as Addr[],
        date: String(r.date),
        text: String(r.text),
        html: String(r.html ?? ''),
        files: JSON.parse(String(r.files)) as FileInfo[],
        seen: !!r.seen,
        answered: !!r.answered,
      }
    : null;

export const mailById = (id: number) =>
  fromRow(db.query('SELECT * FROM mail_messages WHERE id = $id').get({ id }) as Row | null);
export const mailByMessageId = (messageId: string) =>
  fromRow(
    db
      .query(
        "SELECT * FROM mail_messages WHERE message_id = $m ORDER BY box = 'inbox' DESC, id LIMIT 1",
      )
      .get({ m: messageId }) as Row | null,
  );
/** The conversation an email belongs to, oldest first; an email in two folders counts once. */
export function conversation(mail: Mail): Mail[] {
  const rows = db
    .query(
      `SELECT * FROM mail_messages WHERE thread = $t ${mail.box === 'spam' ? '' : "AND box != 'spam'"} ORDER BY date, id`,
    )
    .all({ t: mail.thread }) as Row[];
  const seen = new Set<string>([mail.message_id]);
  return rows
    .map((r) => fromRow(r)!)
    .filter((m) => {
      if (m.id === mail.id) return true;
      if (seen.has(m.message_id)) return false;
      seen.add(m.message_id);
      return true;
    });
}

export type Filter = {
  box?: Box; // without it: received and sent emails, no spam
  q?: string;
  unread?: boolean;
  after?: number; // only emails that got here after the one with this id
  limit?: number;
  offset?: number;
};
/** Newest first, without the HTML version. */
export function listMails(f: Filter): { mails: Mail[]; total: number } {
  const where = [f.box ? 'box = $box' : "box != 'spam'"];
  const values: Record<string, string | number> = f.box ? { box: f.box } : {};
  if (f.unread) where.push("seen = 0 AND box = 'inbox'");
  if (f.after !== undefined) {
    where.push('id > $after');
    values.after = f.after;
  }
  (f.q ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8)
    .forEach((word, i) => {
      const fields = ['subject', 'from_name', 'from_address', 'to_list', 'cc_list', 'text'];
      where.push(`(${fields.map((x) => `${x} LIKE $q${i} ESCAPE '\\'`).join(' OR ')})`);
      values[`q${i}`] = `%${word.replace(/[\\%_]/g, '\\$&')}%`;
    });
  const sql = where.join(' AND ');
  const total = (
    db.query(`SELECT count(*) AS n FROM mail_messages WHERE ${sql}`).get(values) as { n: number }
  ).n;
  const rows = db
    .query(
      `SELECT id, box, uid, message_id, thread, refs, subject, from_name, from_address, reply_to,
              to_list, cc_list, date, text, files, seen, answered
       FROM mail_messages WHERE ${sql} ORDER BY date DESC, id DESC LIMIT $limit OFFSET $offset`,
    )
    .all({ ...values, limit: f.limit ?? 50, offset: f.offset ?? 0 }) as Row[];
  return { mails: rows.map((r) => fromRow(r)!), total };
}
export const unreadMails = () =>
  (
    db.query("SELECT count(*) AS n FROM mail_messages WHERE box = 'inbox' AND seen = 0").get() as {
      n: number;
    }
  ).n;
export const boxCount = (box: Box) =>
  (
    db.query('SELECT count(*) AS n FROM mail_messages WHERE box = $box').get({ box }) as {
      n: number;
    }
  ).n;

/** Who sent this email from here (null: it was sent with another mail app). */
export const sentBy = (messageId: string) =>
  db
    .query('SELECT * FROM mail_sends WHERE message_id = $m AND sent_at IS NOT NULL')
    .get({ m: messageId }) as SendRecord | null;
/** The latest answer sent from here to this email. */
export const answerTo = (messageId: string) =>
  db
    .query(
      'SELECT * FROM mail_sends WHERE answers = $m AND sent_at IS NOT NULL ORDER BY id DESC LIMIT 1',
    )
    .get({ m: messageId }) as SendRecord | null;
export const sendById = (id: number) =>
  db.query('SELECT * FROM mail_sends WHERE id = $id').get({ id }) as SendRecord | null;

// ---- From raw email to a row ----

const flat = (list: Address[] | undefined): Addr[] =>
  (list ?? [])
    .flatMap((a) => (a.group ? a.group : [a]))
    .filter((a) => a.address)
    .map((a) => ({ name: a.name.replace(/\s+/g, ' ').trim().slice(0, 200), address: a.address! }))
    .slice(0, 200);
const ids = (text: string | undefined) => (text ?? '').slice(0, 20_000).match(/<[^<>\s]+>/g) ?? [];

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  bull: '•',
  middot: '·',
  euro: '€',
  copy: '©',
  uuml: 'ü',
  ouml: 'ö',
  auml: 'ä',
  szlig: 'ß',
  eacute: 'é',
};
const decode = (text: string) =>
  text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (all, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? all;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code)
      : '';
  });

/**
 * A readable text version of an email that only has HTML. Anyone can send us HTML of any shape and
 * size, so this walks through it once (no regular expressions over the whole text that a crafted
 * email could make slow).
 */
export function readable(html: string): string {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let link: { url: string; at: number } | null = null;
  let i = 0;
  while (i < html.length) {
    const open = html.indexOf('<', i);
    out.push(decode(html.slice(i, open === -1 ? undefined : open).replace(/\s+/g, ' ')));
    if (open === -1) break;
    if (lower.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const close = html.indexOf('>', open);
    if (close === -1) break;
    const tag = /^<(\/?)([a-z][a-z0-9]*)/.exec(lower.slice(open, open + 20));
    i = close + 1;
    if (!tag) continue;
    const [, end, name] = tag;
    if (!end && ['head', 'style', 'script', 'title', 'template'].includes(name!)) {
      const stop = lower.indexOf(`</${name}`, i);
      if (stop === -1) break;
      i = stop;
    } else if (name === 'br') out.push('\n');
    else if (name === 'li' && !end) out.push('\n- ');
    else if (name === 'td' || name === 'th') out.push(end ? '  ' : '');
    else if (name === 'a' && !end) {
      const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(
        html.slice(open, Math.min(close, open + 4000)),
      );
      const url = decode(href?.[1] ?? href?.[2] ?? href?.[3] ?? '').trim();
      link = /^https?:\/\//i.test(url) ? { url, at: out.length } : null;
    } else if (name === 'a' && link) {
      const label = out.slice(link.at).join('').trim();
      if (label && label !== link.url && !link.url.endsWith(`://${label}`))
        out.push(` (${link.url})`);
      link = null;
    } else if (/^(p|div|tr|table|ul|ol|h[1-6]|blockquote|section|article|hr)$/.test(name!))
      out.push(name === 'p' || name![0] === 'h' ? '\n\n' : '\n');
  }
  const lines = out
    .join('')
    .replace(/[\u200b-\u200f\u034f\u00ad\ufeff]/g, '')
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim());
  return lines
    .filter((l, n) => l || lines[n - 1])
    .join('\n')
    .trim();
}

/** The conversation an email joins: that of an email it refers to, or one of its own. */
function threadOf(messageId: string, refs: string[]) {
  const parent = db
    .query(
      `SELECT thread FROM mail_messages
       WHERE message_id IN (SELECT value FROM json_each($refs)) ORDER BY id LIMIT 1`,
    )
    .get({ refs: JSON.stringify(refs) }) as { thread: string } | null;
  return parent?.thread ?? refs[0] ?? messageId;
}

type Fetched = {
  uid: number;
  flags: Set<string>;
  received: Date;
  source: Buffer;
  tooLarge: boolean;
};
async function store(box: Box, validity: string, m: Fetched): Promise<Mail | null> {
  let e: Partial<Email> = {};
  let problem = '';
  try {
    e = await PostalMime.parse(m.source, { maxNestingDepth: 50, maxPartCount: 1000 });
  } catch (error) {
    problem = `(This email could not be read here: ${(error as Error).message}. Open it in another mail app.)`;
    log('could not parse an email in', box, (error as Error).message);
  }
  if (m.tooLarge)
    problem = '(This email is very large; its end, or an attachment, may be missing here.)';
  const html = (e.html ?? '').slice(0, MAX_HTML);
  const text = [problem, (e.text?.trim() ? e.text : readable(html)).trim()]
    .filter(Boolean)
    .join('\n\n');
  const messageId =
    ids(e.messageId)[0] ??
    `<${createHash('sha256').update(m.source).digest('hex').slice(0, 32)}@no-message-id>`;
  const all = [...new Set([...ids(e.references), ...ids(e.inReplyTo)])].filter(
    (x) => x !== messageId,
  );
  const refs = all.length > 60 ? [...all.slice(0, 1), ...all.slice(-59)] : all;
  const from = flat(e.from ? [e.from] : [])[0] ?? { name: '', address: '' };
  // The time in the email itself, unless it is missing or in the future.
  const claimed = Date.parse(e.date ?? '');
  const date =
    claimed && claimed <= m.received.getTime() + 86_400_000 ? new Date(claimed) : m.received;
  const files: FileInfo[] = (e.attachments ?? [])
    .map((a, index) => ({
      index,
      name: (a.filename || (a.mimeType === 'message/rfc822' ? 'email.eml' : `file-${index + 1}`))
        .replace(/[\u0000-\u001f\u007f/\\\u202a-\u202e\u2066-\u2069]/g, '_')
        .slice(0, 150),
      type: a.mimeType.slice(0, 100),
      size: typeof a.content === 'string' ? a.content.length : a.content.byteLength,
      inline: !!a.related && a.disposition !== 'attachment',
    }))
    .filter((f) => !f.inline)
    .map(({ index, name, type, size }) => ({ index, name, type, size }))
    .slice(0, 100);
  const thread = threadOf(messageId, refs);
  const result = db
    .query(
      `INSERT OR IGNORE INTO mail_messages (box, uidvalidity, uid, message_id, thread, refs, subject,
         from_name, from_address, reply_to, to_list, cc_list, date, text, html, files, seen, answered)
       VALUES ($box, $validity, $uid, $messageId, $thread, $refs, $subject, $fromName, $fromAddress,
         $replyTo, $to, $cc, $date, $text, $html, $files, $seen, $answered)`,
    )
    .run({
      box,
      validity,
      uid: m.uid,
      messageId,
      thread,
      refs: JSON.stringify(refs),
      subject: (e.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 500),
      fromName: from.name,
      fromAddress: from.address,
      replyTo: JSON.stringify(flat(e.replyTo)),
      to: JSON.stringify(flat(e.to)),
      cc: JSON.stringify(flat(e.cc)),
      date: date.toISOString(),
      text: text.slice(0, MAX_TEXT),
      html,
      files: JSON.stringify(files),
      seen: m.flags.has('\\Seen') ? 1 : 0,
      answered: m.flags.has('\\Answered') ? 1 : 0,
    });
  if (!result.changes) return null;
  // Answers that got here before the email they answer join its conversation.
  db.query('UPDATE mail_messages SET thread = $t WHERE thread = $m').run({
    t: thread,
    m: messageId,
  });
  return mailById(Number(result.lastInsertRowid));
}

// ---- The connection to the mail server: one, used by one job at a time ----

let client: ImapFlow | null = null;
let folders: Partial<Record<Box, string>> = {};
let queue: Promise<unknown> = Promise.resolve();
const status = { checkedAt: 0, error: '' };
/** When the mailbox was last checked, and what went wrong the last time (or ''). */
export const mailboxStatus = () => ({ ...status });

const imapError = (error: unknown) => {
  const e = error as {
    authenticationFailed?: boolean;
    responseText?: string;
    message?: string;
    code?: string;
  };
  if (e.authenticationFailed) return 'The mail server refused the address or the password.';
  return [e.code, e.responseText ?? e.message].filter(Boolean).join(': ') || String(error);
};

const newClient = (s: Settings) => {
  const c = new ImapFlow({
    host: s.imap_host,
    port: Number(s.imap_port),
    secure: s.imap_security === 'tls',
    doSTARTTLS: s.imap_security === 'tls' ? undefined : s.imap_security === 'starttls',
    auth: { user: s.box_address, pass: s.box_pass },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 120_000,
    autoIdleDelay: 3000,
    clientInfo: { name: 'ROAR news' },
  });
  c.on('error', (error: Error) => log('connection:', imapError(error)));
  return c;
};

async function connected(): Promise<ImapFlow> {
  if (client?.usable) return client;
  const s = getSettings();
  if (!configured(s)) throw new Error('The mailbox is not connected yet.');
  const c = newClient(s);
  c.on('close', () => {
    if (client === c) client = null;
  });
  // New mail while the connection is idle in the inbox.
  c.on('exists', (event: { path: string; count: number; prevCount: number }) => {
    if (event.path === folders.inbox && event.count > event.prevCount) void syncMailbox();
  });
  await c.connect();
  const list = await c.list();
  const special = (use: string) => list.find((f) => f.specialUse === use)?.path;
  folders = { inbox: 'INBOX', sent: special('\\Sent'), spam: special('\\Junk') };
  if (!folders.sent) folders.sent = (await c.mailboxCreate('Sent')).path;
  client = c;
  return c;
}

function withClient<T>(job: (c: ImapFlow) => Promise<T>): Promise<T> {
  const run = async () => job(await connected());
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}
async function inFolder<T>(c: ImapFlow, box: Box, job: () => Promise<T>): Promise<T> {
  const path = folders[box];
  if (!path) throw new Error(`The mailbox has no ${box} folder.`);
  const lock = await c.getMailboxLock(path);
  try {
    return await job();
  } finally {
    lock.release();
  }
}
const validityOf = (c: ImapFlow) => (c.mailbox ? String(c.mailbox.uidValidity) : '');

const getState = (key: string) =>
  (
    db.query('SELECT value FROM mail_state WHERE key = $key').get({ key }) as {
      value: string;
    } | null
  )?.value ?? '';
const setState = (key: string, value: string) =>
  db
    .query(
      'INSERT INTO mail_state (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = $value',
    )
    .run({ key, value });

/** Bring the local copy of one folder up to date. Returns the emails that are new in it. */
async function syncFolder(c: ImapFlow, box: Box): Promise<Mail[]> {
  if (!folders[box]) return [];
  return inFolder(c, box, async () => {
    const validity = validityOf(c);
    // The folder was made anew on the server: its numbers mean nothing any more.
    db.query('DELETE FROM mail_messages WHERE box = $box AND uidvalidity != $v').run({
      box,
      v: validity,
    });
    const there = new Map<number, Set<string>>();
    if (c.mailbox && c.mailbox.exists)
      for await (const m of c.fetch('1:*', { uid: true, flags: true }, { uid: true }))
        there.set(m.uid, m.flags ?? new Set());
    const here = db
      .query('SELECT id, uid, seen, answered FROM mail_messages WHERE box = $box')
      .all({ box }) as { id: number; uid: number; seen: number; answered: number }[];
    db.transaction(() => {
      for (const row of here) {
        const flags = there.get(row.uid);
        if (!flags) db.query('DELETE FROM mail_messages WHERE id = $id').run({ id: row.id });
        else {
          const seen = flags.has('\\Seen') ? 1 : 0;
          const answered = flags.has('\\Answered') ? 1 : 0;
          if (seen !== row.seen || answered !== row.answered)
            db.query('UPDATE mail_messages SET seen = $s, answered = $a WHERE id = $id').run({
              s: seen,
              a: answered,
              id: row.id,
            });
        }
      }
    })();
    const known = new Set(here.map((r) => r.uid));
    const missing = [...there.keys()].filter((uid) => !known.has(uid)).sort((a, b) => a - b);
    const first = getState(`synced:${box}`) !== validity; // the first copy: nothing in it is news
    const fresh: Mail[] = [];
    for (const uid of missing) {
      const m = await c.fetchOne(
        String(uid),
        {
          uid: true,
          flags: true,
          internalDate: true,
          size: true,
          source: { maxLength: MAX_SOURCE },
        },
        { uid: true },
      );
      if (!m || !m.source) continue; // deleted in the meantime
      const mail = await store(box, validity, {
        uid,
        flags: m.flags ?? new Set(),
        received: new Date(m.internalDate ?? Date.now()),
        source: m.source,
        tooLarge: (m.size ?? 0) > MAX_SOURCE,
      });
      if (mail) fresh.push(mail);
    }
    if (first) {
      setState(`synced:${box}`, validity);
      log(`first copy of ${box}:`, fresh.length, 'emails');
      return [];
    }
    return fresh;
  });
}

/** Put copies of what was sent from here into the mailbox's Sent folder (again, if it failed). */
async function fileSentCopies(c: ImapFlow) {
  const waiting = db
    .query(
      'SELECT id, message_id, sent_at, raw FROM mail_sends WHERE raw IS NOT NULL AND sent_at IS NOT NULL ORDER BY id',
    )
    .all() as { id: number; message_id: string; sent_at: string; raw: Uint8Array }[];
  for (const w of waiting) {
    // Some mail servers keep a copy themselves; then there is nothing to add.
    const found = await inFolder(c, 'sent', () =>
      c.search({ header: { 'message-id': w.message_id } }, { uid: true }),
    );
    if (!found || !found.length)
      await c.append(folders.sent!, Buffer.from(w.raw), ['\\Seen'], new Date(w.sent_at));
    db.query('UPDATE mail_sends SET raw = NULL WHERE id = $id').run({ id: w.id });
  }
}

const who = (a: Addr) => a.name || a.address || 'someone';
export const snippet = (text: string, max = 140) => {
  const line = text
    .slice(0, max * 4)
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

async function announce(fresh: Mail[]) {
  const own = boxAddress();
  const news = fresh.filter(
    (m) =>
      !m.seen &&
      m.from.address.toLowerCase() !== own &&
      Date.now() - Date.parse(m.date) < 3 * 86_400_000,
  );
  if (news.length > 5)
    return notifyAdmins({
      kind: 'mail',
      key: `mails:${news.at(-1)!.id}`,
      title: `${news.length} new emails`,
      body: `From ${[...new Set(news.map((m) => who(m.from)))].slice(0, 6).join(', ')}`,
      url: '/internal/mail',
    });
  for (const m of news)
    await notifyAdmins({
      kind: 'mail',
      key: `mail:${m.message_id}`,
      title: `Email from ${who(m.from)}`,
      body: [m.subject || '(no subject)', snippet(splitQuote(m.text).main)]
        .filter(Boolean)
        .join(': '),
      url: `/internal/mail/${m.id}`,
    });
}

async function syncOnce() {
  if (!configured()) return;
  try {
    const fresh = await withClient(async (c) => {
      await fileSentCopies(c).catch((error) => log('copy to Sent failed:', imapError(error)));
      const inbox = await syncFolder(c, 'inbox');
      const inboxNext = c.mailbox ? c.mailbox.uidNext : undefined;
      await syncFolder(c, 'sent');
      await syncFolder(c, 'spam');
      // Wait for new mail in the inbox (IDLE); if some came in since it was copied, look again.
      if (folders.inbox) {
        const opened = await c.mailboxOpen(folders.inbox);
        if (opened.uidNext !== inboxNext) again = true;
      }
      return inbox;
    });
    if (status.error) log('the mailbox works again');
    status.error = '';
    status.checkedAt = Date.now();
    await announce(fresh);
  } catch (error) {
    const text = imapError(error);
    if (text !== status.error) log('check failed:', text);
    status.error = text;
    client?.close();
    client = null;
  }
}

let running: Promise<void> | null = null;
let again = false;
/** Check the mailbox now (one check at a time; a call during a check starts one more after it). */
export function syncMailbox(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = syncOnce().finally(() => {
    running = null;
    if (again) {
      again = false;
      void syncMailbox();
    }
  });
  return running;
}

export function startMailbox() {
  setTimeout(() => void syncMailbox(), 2000);
  setInterval(() => void syncMailbox(), 60_000);
}

/** Mark as read or unread, here and on the mail server. */
export function markMail(mails: Mail[], seen: boolean) {
  const change = mails.filter((m) => m.seen !== seen);
  if (!change.length) return;
  const save = () => {
    for (const m of change)
      db.query('UPDATE mail_messages SET seen = $s WHERE id = $id').run({
        s: seen ? 1 : 0,
        id: m.id,
      });
  };
  save();
  void flag(change, '\\Seen', seen)
    .then(save) // a check that ran in between may have put the old state back
    .catch((error) => log('marking failed:', imapError(error)));
}
async function flag(mails: Mail[], name: string, on: boolean) {
  await withClient(async (c) => {
    for (const box of new Set(mails.map((m) => m.box)))
      await inFolder(c, box, async () => {
        const uids = mails.filter((m) => m.box === box).map((m) => m.uid);
        if (on) await c.messageFlagsAdd(uids, [name], { uid: true });
        else await c.messageFlagsRemove(uids, [name], { uid: true });
      });
  });
}

/** One attachment, from the mail server. */
export async function attachment(mail: Mail, index: number) {
  const info = mail.files.find((f) => f.index === index);
  if (!info) return null;
  const source = await withClient((c) =>
    inFolder(c, mail.box, async () => {
      const m = await c.fetchOne(String(mail.uid), { source: true }, { uid: true });
      return m ? (m.source ?? null) : null;
    }),
  );
  if (!source) return null;
  const e = await PostalMime.parse(source, { maxNestingDepth: 50, maxPartCount: 1000 });
  const content = e.attachments[index]?.content;
  if (content === undefined) return null;
  return {
    info,
    content:
      typeof content === 'string' ? Buffer.from(content) : Buffer.from(content as Uint8Array),
  };
}

// ---- Connecting (admin page) ----

/** Try the settings: signs in for reading and for sending. '' means it works. */
export async function tryMailbox(s: Settings) {
  const c = newClient(s);
  const reading = await c.connect().then(
    async () => {
      await c.logout().catch(() => {});
      return '';
    },
    (error) => imapError(error),
  );
  c.close();
  const transport = mailboxTransport(s);
  const sending = await transport.verify().then(
    () => '',
    (error) => smtpError(error),
  );
  transport.close();
  return { reading, sending };
}
/** New settings: connect again, and forget the copy of another mailbox. */
export function reconnectMailbox(forget: boolean) {
  client?.close();
  client = null;
  status.error = '';
  status.checkedAt = 0;
  // After a check that may still be running, so it leaves nothing of the old mailbox behind.
  void queue.then(() => {
    if (forget) forgetMailbox();
    return syncMailbox();
  });
}
/** Remove the password and the local copy; the emails stay on the mail server. */
export function disconnectMailbox() {
  saveSettings({ box_pass: '' });
  client?.close();
  client = null;
  status.error = '';
  status.checkedAt = 0;
  forgetMailbox();
  void queue.then(() => {
    if (!configured()) forgetMailbox(); // what a check that was still running added
  });
}
function forgetMailbox() {
  db.transaction(() => {
    for (const table of ['mail_messages', 'mail_sends', 'mail_drafts', 'mail_bulk', 'mail_state'])
      db.query(`DELETE FROM ${table}`).run();
    db.query("DELETE FROM notices WHERE kind = 'mail'").run();
  })();
}

// ---- Writing ----

const mailboxTransport = (s: Settings) =>
  createTransport({ ...s, smtp_user: s.box_address, smtp_pass: s.box_pass });

export const showAddr = (a: Addr) =>
  a.name
    ? `${/^[\p{L}\p{N} .'’_-]+$/u.test(a.name) ? a.name : `"${a.name.replace(/["\\]/g, '')}"`} <${a.address}>`
    : a.address;

/** "Name <a@b.org>, c@d.org": the addresses, or the first part that is not one. */
export function parseAddresses(text: string): { list: Addr[] } | { wrong: string } {
  const list: Addr[] = [];
  for (const a of addressParser(text.replace(/[\r\n;]+/g, ','), { flatten: true })) {
    const address = normalizeEmail(a.address ?? '');
    if (!address) return { wrong: a.address || a.name || text };
    if (!list.some((x) => x.address.toLowerCase() === address.toLowerCase()))
      list.push({ name: a.name.replace(/\s+/g, ' ').trim().slice(0, 200), address });
  }
  return { list };
}

/** Whom an answer goes to: the sender (or whom we wrote to), and with `all` everyone else too. */
export function replyTargets(mail: Mail, all: boolean): { to: Addr[]; cc: Addr[] } {
  const own = boxAddress();
  const others = (list: Addr[], not: Addr[] = []) =>
    list.filter((a, i) => {
      const x = a.address.toLowerCase();
      return (
        x !== own &&
        !not.some((b) => b.address.toLowerCase() === x) &&
        list.findIndex((b) => b.address.toLowerCase() === x) === i
      );
    });
  const ours = mail.box === 'sent' || mail.from.address.toLowerCase() === own;
  const to = others(ours ? mail.to : mail.replyTo.length ? mail.replyTo : [mail.from]);
  return { to, cc: all ? others([...(ours ? [] : mail.to), ...mail.cc], to) : [] };
}
export const replySubject = (mail: Mail) =>
  /^\s*re\s*:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject}`.trim();

const berlin = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin',
  dateStyle: 'medium',
  timeStyle: 'short',
});
const quoted = (mail: Mail) =>
  `On ${berlin.format(new Date(mail.date))} (Berlin), ${showAddr(mail.from)} wrote:\n${mail.text
    .slice(0, 50_000)
    .split('\n')
    .map((l) => (l.startsWith('>') ? `>${l}` : `> ${l}`.trimEnd()))
    .join('\n')}`;

/** An email's own text, and the quoted earlier emails at its end. */
export function splitQuote(text: string): { main: string; quote: string } {
  const lines = text.split('\n');
  let i = lines.length;
  while (i > 0 && (!lines[i - 1]!.trim() || lines[i - 1]!.startsWith('>'))) i--;
  if (!lines.slice(i).some((l) => l.startsWith('>'))) return { main: text, quote: '' };
  // "On … wrote:" above the quote, on one or two lines.
  if (i > 0 && /:\s*$/.test(lines[i - 1]!)) {
    i--;
    if (i > 0 && lines[i - 1]!.trim() && !/^(on|am|le|el|il|op|em)\b/i.test(lines[i]!.trim())) i--;
  }
  return i > 0
    ? { main: lines.slice(0, i).join('\n').trimEnd(), quote: lines.slice(i).join('\n').trim() }
    : { main: text, quote: '' };
}

export type Outgoing = {
  to: string;
  cc: string;
  subject: string;
  text: string;
  answers: Mail | null;
  quote: boolean; // put the email it answers below the text
  files: DraftFile[];
};
/** What is wrong with an email before it can go out, or its addresses. */
export function checkOutgoing(o: Outgoing): { to: Addr[]; cc: Addr[] } | { error: string } {
  const to = parseAddresses(o.to);
  const cc = parseAddresses(o.cc);
  for (const x of [to, cc])
    if ('wrong' in x) return { error: `"${x.wrong}" is not an email address mail can be sent to.` };
  if ('wrong' in to || 'wrong' in cc) return { error: 'Check the addresses.' };
  if (!to.list.length) return { error: 'Say who the email goes to.' };
  if (to.list.length + cc.list.length > MAX_RECIPIENTS)
    return { error: `At most ${MAX_RECIPIENTS} recipients per email.` };
  if (!o.subject.trim()) return { error: 'Write a subject.' };
  if (!o.text.trim()) return { error: 'Write the email.' };
  if (o.text.length > MAX_TEXT) return { error: 'The text is too long.' };
  if (o.files.reduce((n, f) => n + f.size, 0) > MAX_FILES_SIZE)
    return { error: `Attachments can be ${MAX_FILES_SIZE / MB} MB in total.` };
  return { to: to.list, cc: cc.list };
}

/** The same email, for noticing a second try: its content without the time. */
export const contentKey = (o: Outgoing) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        o.to,
        o.cc,
        o.subject,
        o.text,
        o.answers?.message_id ?? '',
        o.files.map((f) => [f.name, f.base64]),
      ]),
    )
    .digest('hex')
    .slice(0, 32);

/** Content sent more than 15 minutes ago may go out again on purpose (see contentKey). */
export const allowAgain = (key: string) =>
  db
    .query("UPDATE mail_sends SET key = key || '#' || id WHERE key = $key AND sent_at < $since")
    .run({ key, since: new Date(Date.now() - 15 * 60_000).toISOString() });

export type SendResult =
  { ok: true; id: number; already: boolean; refused: string[] } | { error: string };

/**
 * Send an email from the mailbox. `key` stands for this one email: sending with the same key again
 * (a double click, an agent that tries again after a timeout) does not send it twice.
 */
export async function sendMail(o: Outgoing, by: Sender, key: string): Promise<SendResult> {
  const s = getSettings();
  if (!configured(s)) return { error: 'The mailbox is not connected yet.' };
  const people = checkOutgoing(o);
  if ('error' in people) return people;
  const recipients = [...people.to, ...people.cc].map((a) => a.address);
  const messageId = `<${randomUUID()}@${s.box_address.split('@')[1]}>`;

  const before = db.query('SELECT * FROM mail_sends WHERE key = $key').get({ key }) as
    (SendRecord & { started_at: string }) | null;
  if (before?.sent_at)
    return {
      ok: true,
      id: before.id,
      already: true,
      refused: before.refused.split(', ').filter(Boolean),
    };
  if (before && Date.now() - Date.parse(before.started_at) < 3 * 60_000)
    return { error: 'This email is being sent right now. Look under Sent in a minute.' };
  if (before) db.query('DELETE FROM mail_sends WHERE id = $id').run({ id: before.id });
  const id = Number(
    db
      .query(
        `INSERT INTO mail_sends (key, message_id, answers, by, agent, recipients, started_at)
         VALUES ($key, $messageId, $answers, $by, $agent, $recipients, $at)`,
      )
      .run({
        key,
        messageId,
        answers: o.answers?.message_id ?? null,
        by: by.name,
        agent: by.agent ? 1 : 0,
        recipients: recipients.join(', '),
        at: now(),
      }).lastInsertRowid,
  );

  const transport = mailboxTransport(s);
  try {
    // Build the email once: the same bytes go out and into the Sent folder.
    const built = await nodemailer
      .createTransport({ streamTransport: true, buffer: true, newline: 'windows' })
      .sendMail({
        from: { name: s.box_name, address: s.box_address },
        to: people.to,
        cc: people.cc,
        subject: o.subject.replace(/\s+/g, ' ').trim(),
        text: o.answers && o.quote ? `${o.text.trimEnd()}\n\n${quoted(o.answers)}` : o.text,
        messageId,
        inReplyTo: o.answers?.message_id,
        references: o.answers ? [...o.answers.refs, o.answers.message_id] : undefined,
        attachments: o.files.map((f) => ({
          filename: f.name,
          contentType: f.type,
          content: Buffer.from(f.base64, 'base64'),
        })),
        disableFileAccess: true,
        disableUrlAccess: true,
      });
    const raw = built.message as Buffer;
    const info = (await transport.sendMail({
      envelope: { from: s.box_address, to: recipients },
      raw,
    })) as { rejected?: (string | { address: string })[] };
    const refused = (info.rejected ?? []).map((r) => (typeof r === 'string' ? r : r.address));
    db.query(
      'UPDATE mail_sends SET sent_at = $t, raw = $raw, refused = $refused WHERE id = $id',
    ).run({ t: now(), raw, refused: refused.join(', '), id });
    log(by.agent ? `${by.name} (agent)` : by.name, 'sent an email to', recipients.length, 'people');
    if (o.answers && !o.answers.answered) {
      const answered = o.answers;
      db.query('UPDATE mail_messages SET answered = 1 WHERE id = $id').run({ id: answered.id });
      void flag([answered], '\\Answered', true).catch((error) =>
        log('marking as answered failed:', imapError(error)),
      );
    }
    void syncMailbox();
    return { ok: true, id, already: false, refused };
  } catch (error) {
    db.query('DELETE FROM mail_sends WHERE id = $id').run({ id });
    log('sending failed:', smtpError(error));
    return { error: `The mail server did not take the email: ${smtpError(error)}` };
  } finally {
    transport.close();
  }
}

// ---- Drafts: written here, not sent yet (by a person, or an agent whose key may not send) ----

const draftRow = (r: Record<string, unknown> | null): Draft | null =>
  r
    ? {
        id: Number(r.id),
        by: String(r.by),
        agent: !!r.agent,
        to: String(r.to_text),
        cc: String(r.cc_text),
        subject: String(r.subject),
        text: String(r.text),
        answers: r.answers === null ? null : String(r.answers),
        quote: !!r.quote,
        files: JSON.parse(String(r.files)) as DraftFile[],
        updated_at: String(r.updated_at),
      }
    : null;
export const draftById = (id: number) =>
  draftRow(
    db.query('SELECT * FROM mail_drafts WHERE id = $id').get({ id }) as Record<
      string,
      unknown
    > | null,
  );
export const allDrafts = () =>
  (
    db.query('SELECT * FROM mail_drafts ORDER BY updated_at DESC, id DESC').all() as Record<
      string,
      unknown
    >[]
  ).map((r) => draftRow(r)!);
export const draftCount = () =>
  (db.query('SELECT count(*) AS n FROM mail_drafts').get() as { n: number }).n;
/** Save a draft: a new one, or over the one with `id`. Returns its id. */
export function saveDraft(o: Outgoing, by: Sender, id?: number): number {
  const values = {
    by: by.name,
    agent: by.agent ? 1 : 0,
    to: o.to.slice(0, 5000),
    cc: o.cc.slice(0, 5000),
    subject: o.subject.replace(/\s+/g, ' ').trim().slice(0, 500),
    text: o.text.slice(0, MAX_TEXT),
    answers: o.answers?.message_id ?? null,
    quote: o.quote ? 1 : 0,
    files: JSON.stringify(o.files),
    at: now(),
  };
  if (id !== undefined && draftById(id)) {
    db.query(
      `UPDATE mail_drafts SET by = $by, agent = $agent, to_text = $to, cc_text = $cc, subject = $subject,
         text = $text, answers = $answers, quote = $quote, files = $files, updated_at = $at WHERE id = $id`,
    ).run({ ...values, id });
    return id;
  }
  return Number(
    db
      .query(
        `INSERT INTO mail_drafts (by, agent, to_text, cc_text, subject, text, answers, quote, files, updated_at)
         VALUES ($by, $agent, $to, $cc, $subject, $text, $answers, $quote, $files, $at)`,
      )
      .run(values).lastInsertRowid,
  );
}
export const deleteDraft = (id: number) =>
  db.query('DELETE FROM mail_drafts WHERE id = $id').run({ id });
