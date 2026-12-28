// Notifications for /internal: the "For you" list on the overview, and Web Push to the devices
// people turn it on for (browser or installed app).
//
// What notifies whom comes from TODO.md itself: every change to it (made on the page or pushed
// from a clone) is compared with the version before, so a task given to someone, a comment that
// mentions someone or a comment on someone's task notifies them, whoever or whatever made it.
// Deadlines are checked a few times an hour. Push messages are encrypted for the device
// (RFC 8291) and signed with the service's own key (VAPID, RFC 8292); no outside account.
import type { webcrypto } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, db, getSettings, now } from './db';
import { personByName, type Person } from './people';
import {
  berlinDay,
  commitsSince,
  fileAt,
  head,
  mentions,
  parseTasks,
  read,
  version,
  type Task,
} from './workspace';

const log = (...args: unknown[]) => console.log(new Date().toISOString(), 'notify:', ...args);

db.exec(`
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY,
    endpoint TEXT NOT NULL UNIQUE,
    person_id INTEGER NOT NULL REFERENCES people (id) ON DELETE CASCADE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    device TEXT,
    created_at TEXT NOT NULL,
    last_ok_at TEXT
  );
  CREATE TABLE IF NOT EXISTS notices (
    id INTEGER PRIMARY KEY,
    person_id INTEGER NOT NULL REFERENCES people (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    url TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (person_id, key)
  );
  CREATE TABLE IF NOT EXISTS internal_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);
const peopleColumns = db.query('PRAGMA table_info(people)').all() as { name: string }[];
if (!peopleColumns.some((c) => c.name === 'notify_off'))
  db.exec("ALTER TABLE people ADD COLUMN notify_off TEXT NOT NULL DEFAULT ''");
// Each note has its own page: the task it is about, the words that caused it, read or not.
const noticeColumns = (db.query('PRAGMA table_info(notices)').all() as { name: string }[]).map(
  (c) => c.name,
);
for (const [column, type] of [
  ['task_id', 'TEXT'],
  ['quote', 'TEXT'],
  ['read_at', 'TEXT'],
  ['pushed_at', 'TEXT'],
] as const)
  if (!noticeColumns.includes(column)) db.exec(`ALTER TABLE notices ADD COLUMN ${column} ${type}`);

// ---- What people can be notified about ----

export const KINDS = {
  tasks: 'A task is given to you, or someone else finishes one of your tasks',
  talk: 'Someone mentions you, or comments on one of your tasks',
  due: 'Your tasks are due: three days before, on the day, and when overdue',
  access: 'Someone asks for access (admins)',
  mail: 'An email arrives in the shared mailbox, or your agent sends one (admins)',
} as const;
export type Kind = keyof typeof KINDS;
/** Notes only admins may see: members, and admins looking at the area as a member, never do. */
export const ADMIN_KINDS: Kind[] = ['access', 'mail'];
export type Quote = { by: string; date: string | null; text: string };
export type Notice = {
  kind: Kind;
  key: string;
  title: string;
  body: string;
  url: string; // where it happened (the task in the list, or the people page)
  task?: string; // the task's id, for the note's own page
  quote?: Quote; // the comment or note that caused it
};
export type StoredNotice = {
  id: number;
  kind: Kind | 'test';
  title: string;
  body: string;
  url: string;
  task_id: string | null;
  quote: Quote | null;
  created_at: string;
  read_at: string | null;
  pushed_at: string | null;
};

export const notifyOff = (personId: number) =>
  (
    (
      db.query('SELECT notify_off FROM people WHERE id = $id').get({ id: personId }) as {
        notify_off: string;
      } | null
    )?.notify_off ?? ''
  )
    .split(',')
    .filter(Boolean) as Kind[];
export const setNotifyOff = (personId: number, kinds: Kind[]) =>
  db
    .query('UPDATE people SET notify_off = $off WHERE id = $id')
    .run({ id: personId, off: kinds.join(',') });

const stored = (row: Record<string, unknown> | null): StoredNotice | null =>
  row
    ? ({
        ...row,
        quote: row.quote ? (JSON.parse(String(row.quote)) as Quote) : null,
      } as StoredNotice)
    : null;

const without = (kinds: Kind[]) =>
  kinds.length ? `AND kind NOT IN (${kinds.map((k) => `'${k}'`).join(', ')})` : '';
/** `except`: leave out notes of these kinds (ADMIN_KINDS, for everyone but admins). */
export const noticesFor = (personId: number, limit = 10, unreadOnly = false, except: Kind[] = []) =>
  (
    db
      .query(
        `SELECT * FROM notices WHERE person_id = $id ${unreadOnly ? 'AND read_at IS NULL' : ''} ${without(except)} ORDER BY id DESC LIMIT $limit`,
      )
      .all({ id: personId, limit }) as Record<string, unknown>[]
  ).map((r) => stored(r)!);
/** One of the person's own notes (nobody sees another person's). */
export const noticeById = (personId: number, id: number) =>
  stored(
    db
      .query('SELECT * FROM notices WHERE person_id = $p AND id = $id')
      .get({ p: personId, id }) as Record<string, unknown> | null,
  );
export const unreadCount = (personId: number, except: Kind[] = []) =>
  (
    db
      .query(
        `SELECT count(*) AS n FROM notices WHERE person_id = $p AND read_at IS NULL ${without(except)}`,
      )
      .get({ p: personId }) as { n: number }
  ).n;
/**
 * The note last pushed to the person, if that was in the last two minutes and it is still unread:
 * where the app goes when it starts (a tapped notification may open the app at its start page
 * whatever the link says). Only the latest push counts, so reading it ends the jumping.
 */
export function freshlyPushed(personId: number, seconds = 120) {
  const last = db
    .query(
      'SELECT id, read_at FROM notices WHERE person_id = $p AND pushed_at > $since ORDER BY pushed_at DESC, id DESC LIMIT 1',
    )
    .get({ p: personId, since: new Date(Date.now() - seconds * 1000).toISOString() }) as {
    id: number;
    read_at: string | null;
  } | null;
  return last && !last.read_at ? last.id : null;
}
const markPushed = (id: number | bigint) =>
  db.query('UPDATE notices SET pushed_at = $t WHERE id = $id').run({ t: now(), id: Number(id) });

export const markRead = (personId: number, id?: number) =>
  db
    .query(
      `UPDATE notices SET read_at = $t WHERE person_id = $p AND read_at IS NULL ${id === undefined ? '' : 'AND id = $id'}`,
    )
    .run({ t: now(), p: personId, ...(id === undefined ? {} : { id }) });

/** Someone opened what a note is about, without going through the note. */
export const markReadAt = (personId: number, url: string) =>
  db
    .query(
      'UPDATE notices SET read_at = $t WHERE person_id = $p AND url = $url AND read_at IS NULL',
    )
    .run({ t: now(), p: personId, url });

// ---- Web Push ----

type Bytes = Uint8Array<ArrayBuffer>;
const b64u = (bytes: Uint8Array | ArrayBuffer) =>
  Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString('base64url');
const fromB64u = (text: string): Bytes => new Uint8Array(Buffer.from(text, 'base64url'));
const utf8 = (text: string): Bytes => new Uint8Array(new TextEncoder().encode(text));
const concat = (...parts: Uint8Array[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

// The service's signing key (VAPID), made once; browsers tie each subscription to its public key.
const keyFile = join(dataDir, 'push-key.json');
if (!existsSync(keyFile)) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  writeFileSync(
    keyFile,
    `${JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey))}\n`,
    { mode: 0o600 },
  );
}
const jwk = JSON.parse(readFileSync(keyFile, 'utf8')) as webcrypto.JsonWebKey;
const signingKey = await crypto.subtle.importKey(
  'jwk',
  jwk,
  { name: 'ECDSA', namedCurve: 'P-256' },
  false,
  ['sign'],
);
/** The public key browsers need to subscribe (applicationServerKey), base64url. */
export const pushPublicKey = b64u(
  concat(new Uint8Array([4]), fromB64u(jwk.x ?? ''), fromB64u(jwk.y ?? '')),
);

async function vapid(endpoint: string) {
  const header = b64u(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(
    utf8(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
        sub: new URL(getSettings().public_url).origin,
      }),
    ),
  );
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    signingKey,
    utf8(`${header}.${claims}`),
  );
  return `vapid t=${header}.${claims}.${b64u(signature)}, k=${pushPublicKey}`;
}

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, bytes: number) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8),
  );
}

/** Encrypt a message for one device: RFC 8291 with the aes128gcm content coding (RFC 8188). */
export async function encrypt(payload: Bytes, p256dh: Bytes, auth: Bytes) {
  const device = await crypto.subtle.importKey(
    'raw',
    p256dh,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  const localPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: device }, local.privateKey, 256),
  );
  const ikm = await hkdf(auth, shared, concat(utf8('WebPush: info\0'), p256dh, localPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce },
      key,
      concat(payload, new Uint8Array([2])),
    ),
  );
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = localPublic.length;
  return concat(header, localPublic, sealed);
}

// Only the browsers' push services: the server never posts to an address a member made up.
const PUSH_HOSTS =
  /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const testOrigin = process.env.PUSH_TEST_ORIGIN ?? ''; // tests only, never set on the server
export function pushEndpointOk(endpoint: string) {
  try {
    const url = new URL(endpoint);
    if (testOrigin && url.origin === testOrigin) return true;
    return url.protocol === 'https:' && !url.port && !url.username && PUSH_HOSTS.test(url.hostname);
  } catch {
    return false;
  }
}

type Subscription = {
  id: number;
  endpoint: string;
  person_id: number;
  p256dh: string;
  auth: string;
  device: string | null;
  created_at: string;
  last_ok_at: string | null;
};

export const subscriptionsOf = (personId: number) =>
  db
    .query('SELECT * FROM push_subscriptions WHERE person_id = $id ORDER BY id')
    .all({ id: personId }) as Subscription[];
export const knowsEndpoint = (personId: number, endpoint: string) =>
  !!db
    .query('SELECT 1 FROM push_subscriptions WHERE person_id = $p AND endpoint = $e')
    .get({ p: personId, e: endpoint });

export function saveSubscription(person: Person, input: unknown, device: string): string | null {
  const sub = (input ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const endpoint = String(sub.endpoint ?? '');
  const p256dh = String(sub.keys?.p256dh ?? '');
  const auth = String(sub.keys?.auth ?? '');
  if (endpoint.length > 1000 || !pushEndpointOk(endpoint))
    return "This browser's push service is not supported here.";
  const key = fromB64u(p256dh);
  if (key.length !== 65 || key[0] !== 4 || fromB64u(auth).length !== 16)
    return 'The browser sent an unusable subscription.';
  const others = subscriptionsOf(person.id).filter((s) => s.endpoint !== endpoint);
  if (others.length >= 10) return 'Ten devices get notifications already. Remove one first.';
  db.query(
    `INSERT INTO push_subscriptions (endpoint, person_id, p256dh, auth, device, created_at)
     VALUES ($endpoint, $person, $p256dh, $auth, $device, $at)
     ON CONFLICT (endpoint) DO UPDATE SET person_id = $person, p256dh = $p256dh, auth = $auth, device = $device`,
  ).run({ endpoint, person: person.id, p256dh, auth, device: device.slice(0, 60), at: now() });
  return null;
}

export const removeSubscription = (personId: number, where: { endpoint?: string; id?: number }) =>
  db
    .query('DELETE FROM push_subscriptions WHERE person_id = $p AND (endpoint = $e OR id = $id)')
    .run({ p: personId, e: where.endpoint ?? '', id: where.id ?? -1 }).changes;

/** "Chrome on Android", "Safari on iPhone": enough to tell one's devices apart. */
export function deviceName(userAgent: string) {
  const ua = userAgent;
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Macintosh|Mac OS X/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /CrOS/.test(ua)
              ? 'ChromeOS'
              : /Linux/.test(ua)
                ? 'Linux'
                : 'a device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /OPR\//.test(ua)
        ? 'Opera'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : '';
  return browser ? `${browser} on ${os}` : os;
}

type Sent = 'ok' | 'gone' | 'failed';
async function sendPush(
  sub: Subscription,
  message: { title: string; body: string; url: string; tag: string; unread?: number },
): Promise<Sent> {
  try {
    const body = await encrypt(
      utf8(JSON.stringify(message)),
      fromB64u(sub.p256dh),
      fromB64u(sub.auth),
    );
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: await vapid(sub.endpoint),
        TTL: String(3 * 24 * 3600),
        Urgency: 'normal',
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404 || res.status === 410) {
      db.query('DELETE FROM push_subscriptions WHERE id = $id').run({ id: sub.id });
      log('device gone, removed:', sub.device);
      return 'gone';
    }
    if (!res.ok) {
      log(
        'push refused:',
        res.status,
        (await res.text().catch(() => '')).slice(0, 200),
        sub.device,
      );
      return 'failed';
    }
    db.query('UPDATE push_subscriptions SET last_ok_at = $t WHERE id = $id').run({
      t: now(),
      id: sub.id,
    });
    return 'ok';
  } catch (error) {
    log('push failed:', String(error), sub.device);
    return 'failed';
  }
}

const short = (text: string, max = 180) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** Record a notice for one person (once per key) and push it to their devices. */
export async function notify(personId: number, notice: Notice) {
  const added = db
    .query(
      `INSERT OR IGNORE INTO notices (person_id, kind, key, title, body, url, task_id, quote, created_at)
       VALUES ($p, $kind, $key, $title, $body, $url, $task, $quote, $at)`,
    )
    .run({
      p: personId,
      kind: notice.kind,
      key: notice.key,
      title: short(notice.title, 80),
      body: short(notice.body, 300),
      url: notice.url,
      task: notice.task ?? null,
      quote: notice.quote
        ? JSON.stringify({ ...notice.quote, text: short(notice.quote.text, 1000) })
        : null,
      at: now(),
    });
  if (!added.changes || notifyOff(personId).includes(notice.kind)) return;
  // A tap opens the note's own page: what happened, and the task as it is now. An email is its
  // own page.
  const message = {
    title: short(notice.title, 80),
    body: short(notice.body),
    url: notice.kind === 'mail' ? notice.url : `/internal/notices/${added.lastInsertRowid}`,
    tag: notice.key.slice(0, 60),
    unread: unreadCount(personId),
  };
  const devices = subscriptionsOf(personId);
  if (devices.length) markPushed(added.lastInsertRowid);
  await Promise.all(devices.map((s) => sendPush(s, message)));
}

async function notifyName(name: string, notice: Notice) {
  const person = personByName(name);
  if (person && person.role !== 'pending') await notify(person.id, notice);
}

export async function notifyAdmins(notice: Notice) {
  const admins = db.query("SELECT id FROM people WHERE role = 'admin'").all() as { id: number }[];
  for (const a of admins) await notify(a.id, notice);
}

/** A test message to all of one person's devices. */
/**
 * A test note for all of one person's devices, sent after `delayMs` so there is time to leave the
 * app and see how a notification arrives and where a tap leads. It is a real note with its own page.
 */
export function testPush(personId: number, delayMs = 10_000) {
  const devices = subscriptionsOf(personId);
  if (!devices.length) return { devices: 0 };
  const added = db
    .query(
      `INSERT INTO notices (person_id, kind, key, title, body, url, created_at)
       VALUES ($p, 'test', $key, 'Test note', $body, '/internal/account#notifications', $at)`,
    )
    .run({
      p: personId,
      key: `test:${Date.now()}`,
      body: 'Notifications work on this device. A tap on the notification opens this page.',
      at: now(),
    });
  const message = {
    title: 'Test note',
    body: 'Notifications work on this device. Tap to open this note.',
    url: `/internal/notices/${added.lastInsertRowid}`,
    tag: 'test',
    unread: unreadCount(personId),
  };
  setTimeout(() => {
    markPushed(added.lastInsertRowid);
    void Promise.all(devices.map((d) => sendPush(d, message))).then((results) =>
      log('test note', added.lastInsertRowid, 'sent:', results.join(', ')),
    );
  }, delayMs);
  return { devices: devices.length };
}

// ---- What a change to TODO.md means for whom ----

const taskUrl = (t: Task) => `/internal/tasks?show=all#task-${t.id}`;
const day = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
const words = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2),
  );
function similar(a: string, b: string) {
  const x = words(a);
  const y = words(b);
  const both = [...x].filter((w) => y.has(w)).length;
  return both / Math.max(1, new Set([...x, ...y]).size);
}

/** Pair each task with the same task before the change: same text, or reworded (most words kept). */
function pairTasks(before: Task[], after: Task[]) {
  const pairs = new Map<Task, Task>();
  const left = [...before];
  for (const t of after) {
    const i = left.findIndex((b) => b.text.toLowerCase() === t.text.toLowerCase());
    if (i >= 0) pairs.set(t, left.splice(i, 1)[0]!);
  }
  for (const t of after) {
    if (pairs.has(t)) continue;
    let best = -1;
    let score = 0.5;
    left.forEach((b, i) => {
      const s = similar(b.text, t.text);
      if (s >= score) [best, score] = [i, s];
    });
    if (best >= 0) pairs.set(t, left.splice(best, 1)[0]!);
  }
  return pairs;
}

export type Event = { to: string; notice: Notice };

/** The notices that one change of TODO.md (by `author`) causes. */
/** What a change of TODO.md (one commit, `commit`, by `author`) means for whom. */
export function taskEvents(
  beforeText: string,
  afterText: string,
  author: string,
  commit = '',
): Event[] {
  const at = commit ? `:${commit.slice(0, 10)}` : ''; // being given a task twice is two notes
  const before = parseTasks(beforeText).tasks;
  const after = parseTasks(afterText).tasks;
  const pairs = pairTasks(before, after);
  const commentKey = (c: {
    author: string | null;
    agent?: boolean;
    date: string | null;
    text: string;
  }) => `${c.author}${c.agent ? ' (agent)' : ''}|${c.date}|${c.text}`;
  const had = new Map<string, number>();
  for (const t of before)
    for (const c of t.comments) had.set(commentKey(c), (had.get(commentKey(c)) ?? 0) + 1);
  const seen = new Map<string, number>();
  const out: Event[] = [];
  for (const t of after) {
    const old = pairs.get(t);
    const url = taskUrl(t);
    if (!t.done)
      for (const w of t.who)
        if (w !== author && !(old?.who ?? []).includes(w))
          out.push({
            to: w,
            notice: {
              kind: 'tasks',
              key: `assigned:${t.id}${at}`,
              title: `${author} gives you a task`,
              body: `${t.text}${t.due ? ` · due ${day(t.due)}` : ''}`,
              url,
              task: t.id,
            },
          });
    if (!t.done && old)
      for (const w of old.who)
        if (w !== author && !t.who.includes(w))
          out.push({
            to: w,
            notice: {
              kind: 'tasks',
              key: `unassigned:${t.id}${at}`,
              title: `${author} takes you off a task`,
              body: `${t.text} · ${t.who.length ? `now: ${t.who.map((x) => `@${x}`).join(' ')}` : 'nobody is on it now'}`,
              url,
              task: t.id,
            },
          });
    if (!t.done && old && old.due !== t.due)
      for (const w of t.who)
        if (w !== author && old.who.includes(w))
          // people new on the task got "gives you a task", with the date
          out.push({
            to: w,
            notice: {
              kind: 'tasks',
              key: `deadline:${t.id}:${t.due ?? `none:${old.due}`}`,
              title: !t.due
                ? `${author} removes the deadline of your task`
                : old.due
                  ? `${author} moves your deadline`
                  : `${author} sets a deadline for your task`,
              body: `${t.text}${t.due ? ` · due ${day(t.due)}` : ''}${old.due ? ` (was ${day(old.due)})` : ''}`,
              url,
              task: t.id,
            },
          });
    const fresh = t.comments.filter((c) => {
      const n = (seen.get(commentKey(c)) ?? 0) + 1;
      seen.set(commentKey(c), n);
      return n > (had.get(commentKey(c)) ?? 0);
    });
    const finished = t.done && !!old && !old.done;
    const note = finished ? fresh.find((c) => (c.author ?? author) === author) : undefined;
    if (finished)
      for (const w of t.who)
        if (w !== author)
          out.push({
            to: w,
            notice: {
              kind: 'tasks',
              key: `done:${t.id}:${t.doneOn ?? ''}`,
              title: `${author} finished your task`,
              body: `${t.text}${note ? ` · "${note.text}"` : ''}`,
              url,
              task: t.id,
              quote: note
                ? {
                    by: note.agent ? `${author} (agent)` : author,
                    date: note.date,
                    text: note.text,
                  }
                : undefined,
            },
          });
    for (const c of fresh) {
      const by = c.author ?? author;
      const signed = c.agent ? `${by} (agent)` : by; // "alice (agent) mentions you"
      const key = `comment:${version(`${t.id}|${commentKey(c)}`).slice(0, 12)}`;
      const quote = { by: signed, date: c.date, text: c.text };
      // People on a finished task get "finished" with the note; nobody gets two notes for it.
      const named = mentions(c.text).filter((m) => m !== by && !(c === note && t.who.includes(m)));
      for (const m of named)
        out.push({
          to: m,
          notice: {
            kind: 'talk',
            key,
            title: `${signed} mentions you`,
            body: `${c.text} · on: ${t.text}`,
            url,
            task: t.id,
            quote,
          },
        });
      if (c === note) continue; // the people on the task got "finished", with this note
      for (const w of t.who)
        if (w !== by && !named.includes(w))
          out.push({
            to: w,
            notice: {
              kind: 'talk',
              key,
              title: `${signed} comments on your task`,
              body: `${c.text} · on: ${t.text}`,
              url,
              task: t.id,
              quote,
            },
          });
    }
  }
  return out;
}

// ---- Watching the workspace, and deadlines ----

const getState = (key: string) =>
  (
    db.query('SELECT value FROM internal_state WHERE key = $key').get({ key }) as {
      value: string;
    } | null
  )?.value ?? '';
const setState = (key: string, value: string) =>
  db
    .query(
      'INSERT INTO internal_state (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = $value',
    )
    .run({ key, value });

async function scan() {
  try {
    const current = head();
    const seen = getState('seen_head');
    if (!current || seen === current) return;
    if (seen)
      for (const c of commitsSince(seen))
        for (const e of taskEvents(
          fileAt(c.parent, 'TODO.md'),
          fileAt(c.hash, 'TODO.md'),
          c.author.toLowerCase(),
          c.hash,
        ))
          await notifyName(e.to, e.notice);
    setState('seen_head', current);
  } catch (error) {
    log('scan failed:', String(error));
  }
}

let scanning: Promise<void> | null = null;
let again = false;
/** Notify about every change to TODO.md since the last look (page edits and pushes alike). */
export function scanWorkspace(): Promise<void> {
  if (scanning) {
    again = true; // a change during this scan: look once more right after
    return scanning;
  }
  // .finally runs after the assignment, even when scan() finishes at once.
  scanning = scan().finally(() => {
    scanning = null;
    if (again) {
      again = false;
      void scanWorkspace();
    }
  });
  return scanning;
}

const recentlyAssigned = (name: string, taskId: string, at: Date) =>
  !!db
    .query(
      `SELECT 1 FROM notices n JOIN people p ON p.id = n.person_id
       WHERE p.username = $name AND (n.key = $key OR n.key LIKE $key || ':%') AND n.created_at > $since`,
    )
    .get({
      name,
      key: `assigned:${taskId}`,
      since: new Date(at.getTime() - 12 * 3600_000).toISOString(),
    });

/** Remind the people on open tasks: three days before, on the day, and once when overdue. */
export async function remindDeadlines(at = new Date()) {
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Berlin',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(at),
  );
  if (hour < 8 || hour >= 21) return; // not at night
  const today = Date.parse(berlinDay(at));
  for (const t of parseTasks(read('TODO.md')).tasks) {
    if (t.done || !t.due || !t.who.length) continue;
    const days = Math.round((Date.parse(t.due) - today) / 86_400_000);
    const stage =
      days < -7 ? null : days < 0 ? 'late' : days === 0 ? 'today' : days <= 3 ? 'soon' : null;
    if (!stage) continue;
    const title =
      stage === 'late'
        ? `Overdue since ${day(t.due)}`
        : stage === 'today'
          ? 'Due today'
          : days === 1
            ? 'Due tomorrow'
            : `Due in ${days} days`;
    for (const w of t.who) {
      // Just given the task (with its due date in the note)? Then "due soon" can wait a while.
      if (stage === 'soon' && recentlyAssigned(w, t.id, at)) continue;
      await notifyName(w, {
        kind: 'due',
        key: `due:${stage}:${t.id}:${t.due}`,
        title,
        body: t.text,
        url: taskUrl(t),
        task: t.id,
      });
    }
  }
}

export function startNotifier() {
  let lastReminder = 0;
  const tick = async () => {
    await scanWorkspace();
    if (Date.now() - lastReminder > 10 * 60_000) {
      lastReminder = Date.now();
      await remindDeadlines().catch((error) => log('reminders failed:', String(error)));
    }
  };
  setTimeout(tick, 3000);
  setInterval(tick, 30_000);
}
