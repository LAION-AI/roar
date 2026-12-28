// Bulk emails: one text with fields such as <RECIPIENT> and <TOPIC>, sent as a separate email to
// each person with that person's words filled in. Every email goes through sendMail (mailbox.ts),
// so each one is filed under Sent like an email written by hand.
//
// The list is stored before anything goes out and each result is stored as it happens. Emails leave
// one at a time, at the pace set for mailings. A restart in between never sends an email twice: what
// was under way then is marked as unclear, and a person decides.
import { randomUUID } from 'node:crypto';
import { db, getSettings, now } from './db';
import { checkOutgoing, parseAddresses, sendMail, type DraftFile, type Outgoing } from './mailbox';
import { notify } from './notify';

const log = (...args: unknown[]) => console.log(new Date().toISOString(), 'bulk:', ...args);

export const MAX_BULK = 100;
const MAX_VALUE = 5000;
/** After this many failures in a row something is wrong with more than one address: stop. */
const STOP_AFTER = 3;

/** One email of a bulk email. `moved`: it went on into a new draft. */
export type BulkRow = {
  to: string;
  values: Record<string, string>;
  state: 'waiting' | 'sending' | 'sent' | 'failed' | 'unclear' | 'moved';
  error?: string;
  send?: number; // mail_sends.id
};
export type Bulk = {
  id: number;
  key: string;
  by: string;
  state: 'draft' | 'sending' | 'stopped' | 'done';
  subject: string;
  text: string;
  rows: BulkRow[];
  files: DraftFile[];
  note: string;
  updated_at: string;
  started_at: string | null;
};
export type BulkContent = Pick<Bulk, 'subject' | 'text' | 'files'> & {
  rows: { to: string; values: Record<string, string> }[];
};

// ---- Fields ----

/** <RECIPIENT>, <topic>, <first name>: a word or a few in angle brackets, never a link or address. */
export const FIELD = /<(\p{L}[\p{L}\p{N} _-]{0,29})>/gu;
export const fieldName = (text: string) => text.trim().replace(/\s+/g, ' ').toUpperCase();
/** The fields in the order they are asked for: those of the text, then those only in the subject. */
export const fieldsOf = (b: { subject: string; text: string }) => [
  ...new Set([...`${b.text}\n${b.subject}`.matchAll(FIELD)].map((m) => fieldName(m[1]!))),
];
/** Fill in once: what someone enters is never searched for fields again. */
export const fill = (template: string, values: Record<string, string>) =>
  template.replace(FIELD, (whole, name: string) => values[fieldName(name)]?.trim() || whole);

const isEmpty = (r: { to: string; values: Record<string, string> }) =>
  !r.to.trim() && !Object.values(r.values).some((v) => v.trim());

const outgoing = (b: BulkContent, r: { to: string; values: Record<string, string> }): Outgoing => ({
  to: r.to,
  cc: '',
  subject: fill(b.subject, r.values),
  text: fill(b.text, r.values),
  answers: null,
  quote: false,
  files: b.files,
});

/** Everything that has to be put right before this can go out. */
export function bulkProblems(b: BulkContent): string[] {
  if (!b.subject.trim()) return ['Write a subject.'];
  if (!b.text.trim()) return ['Write the text.'];
  if (!b.rows.length) return ['Add at least one email.'];
  if (b.rows.length > MAX_BULK) return [`At most ${MAX_BULK} emails at once.`];
  const fields = fieldsOf(b);
  return b.rows.flatMap((r, i) => {
    const name = `Email ${i + 1}`;
    if (!r.to.trim()) return [`${name}: the email address is missing.`];
    const to = parseAddresses(r.to);
    if ('list' in to && to.list.length > 1)
      return [`${name}: one address per email. Add another email for the second one.`];
    const missing = fields.filter((f) => !r.values[f]?.trim());
    if (missing.length) return [`${name}: fill in ${missing.map((f) => `<${f}>`).join(', ')}.`];
    const checked = checkOutgoing(outgoing(b, r));
    return 'error' in checked ? [`${name}: ${checked.error}`] : [];
  });
}

/** The emails as the page sends them (JSON); lines without anything in them are left out. */
export function readRows(json: string): BulkContent['rows'] {
  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch {
    return [];
  }
  return (Array.isArray(list) ? list.slice(0, 1000) : [])
    .map((r: { to?: unknown; values?: unknown } | null) => ({
      to: String(r?.to ?? '').slice(0, 500),
      values: Object.fromEntries(
        Object.entries((r?.values ?? {}) as Record<string, unknown>)
          .slice(0, 50)
          .map(([k, v]) => [
            fieldName(k).slice(0, 40),
            String(v ?? '')
              .replace(/\r\n?/g, '\n')
              .slice(0, MAX_VALUE),
          ]),
      ),
    }))
    .filter((r) => !isEmpty(r));
}

// ---- Stored ----

type Stored = Omit<Bulk, 'rows' | 'files'> & { rows: string; files: string };
const fromStored = (r: Stored | null): Bulk | null =>
  r ? { ...r, rows: JSON.parse(r.rows) as BulkRow[], files: JSON.parse(r.files) } : null;

export const bulkById = (id: number) =>
  fromStored(db.query('SELECT * FROM mail_bulk WHERE id = $id').get({ id }) as Stored | null);
export const bulkByKey = (key: string) =>
  fromStored(db.query('SELECT * FROM mail_bulk WHERE key = $key').get({ key }) as Stored | null);
/** Drafts, and those still going out or stopped; or the latest that are done. */
export const listBulk = (which: 'open' | 'done') =>
  (
    db
      .query(
        `SELECT * FROM mail_bulk WHERE ${which === 'open' ? "state <> 'done'" : "state = 'done'"}
         ORDER BY updated_at DESC, id DESC LIMIT ${which === 'open' ? 100 : 10}`,
      )
      .all() as Stored[]
  ).map((r) => fromStored(r)!);
export const openBulkCount = () =>
  (db.query("SELECT count(*) AS n FROM mail_bulk WHERE state <> 'done'").get() as { n: number }).n;

/** Save a draft. `key` stands for one form, so saving or sending twice makes one, not two. */
export function saveBulk(b: BulkContent, by: string, key: string): Bulk {
  db.query(
    `INSERT INTO mail_bulk (key, by, state, subject, text, rows, files, note, updated_at)
     VALUES ($key, $by, 'draft', $subject, $text, $rows, $files, '', $at)
     ON CONFLICT (key) DO UPDATE SET by = $by, subject = $subject, text = $text, rows = $rows,
       files = $files, updated_at = $at WHERE state = 'draft'`,
  ).run({
    key,
    by,
    subject: b.subject.replace(/\s+/g, ' ').trim().slice(0, 500),
    text: b.text.slice(0, 300_000),
    rows: JSON.stringify(b.rows.map((r) => ({ to: r.to, values: r.values, state: 'waiting' }))),
    files: JSON.stringify(b.files),
    at: now(),
  });
  return bulkByKey(key)!;
}
export const deleteBulkDraft = (id: number) =>
  db.query("DELETE FROM mail_bulk WHERE id = $id AND state = 'draft'").run({ id });

const setRow = (id: number, index: number, row: BulkRow) =>
  db
    .query('UPDATE mail_bulk SET rows = json_replace(rows, $path, json($row)) WHERE id = $id')
    .run({ id, path: `$[${index}]`, row: JSON.stringify(row) });
const setState = (id: number, state: Bulk['state'], note = '') =>
  db
    .query('UPDATE mail_bulk SET state = $state, note = $note, updated_at = $at WHERE id = $id')
    .run({ id, state, note, at: now() });

export const unsent = (b: Bulk) =>
  b.rows.filter((r) => ['waiting', 'failed', 'unclear'].includes(r.state));

/** An email is going out right now, also for a moment after "Stop". */
export const isBusy = (b: Bulk) => b.rows.some((r) => r.state === 'sending');

/** Start sending a draft, or go on with a stopped one. Only the first of two clicks does. */
export function startBulk(id: number, by: string) {
  const started = db
    .query(
      `UPDATE mail_bulk SET state = 'sending', note = '', by = $by, started_at = $at, updated_at = $at
       WHERE id = $id AND state IN ('draft', 'stopped')`,
    )
    .run({ id, by, at: now() }).changes;
  if (started) log(by, 'starts bulk email', id);
  work();
}
/** Stop after the email that is going out right now. */
export function stopBulk(id: number, by: string) {
  const stopped = db
    .query(
      "UPDATE mail_bulk SET state = 'stopped', note = $note, updated_at = $at WHERE id = $id AND state = 'sending'",
    )
    .run({ id, note: `Stopped by ${by}.`, at: now() }).changes;
  if (stopped) log(by, 'stops bulk email', id);
}
/** Put what was not sent into a new draft, to correct it and send it. */
export function restAsDraft(b: Bulk, by: string): Bulk | null {
  const rest = unsent(b);
  if (!rest.length || !['stopped', 'done'].includes(b.state) || isBusy(b)) return null;
  return db.transaction(() => {
    const draft = saveBulk({ ...b, rows: rest }, by, `rest:${randomUUID()}`);
    b.rows.forEach((r, i) => {
      if (rest.includes(r)) setRow(b.id, i, { ...r, state: 'moved' });
    });
    setState(b.id, 'done', b.note);
    db.query("UPDATE mail_bulk SET files = '[]' WHERE id = $id").run({ id: b.id });
    return draft;
  })();
}

// ---- Sending ----

const perMinute = () => Math.min(Math.max(Number(getSettings().rate_per_minute) || 10, 1), 120);
/** How long the rest will take, in minutes. */
export const minutesFor = (emails: number) => Math.max(1, Math.ceil(emails / perMinute()));

const nextBulk = () =>
  fromStored(
    db
      .query("SELECT * FROM mail_bulk WHERE state = 'sending' ORDER BY started_at, id LIMIT 1")
      .get() as Stored | null,
  );

let working = false;
/** One worker for all bulk emails, so together they keep to the pace. */
function work() {
  if (working) return;
  working = true;
  void sendAll().catch((error) => {
    working = false;
    log('stopped working:', (error as Error).message);
    interrupted('Stopped by an error on our side.');
  });
}

async function sendAll() {
  let failures = { id: 0, count: 0 };
  for (;;) {
    const b = nextBulk();
    if (!b) {
      working = false;
      return;
    }
    const index = b.rows.findIndex((r) => r.state === 'waiting');
    if (index < 0) {
      finish(b);
      continue;
    }
    if (failures.id !== b.id) failures = { id: b.id, count: 0 };
    const row = b.rows[index]!;
    setRow(b.id, index, { ...row, state: 'sending' });
    const result = await sendMail(
      outgoing(b, row),
      { name: b.by, agent: false },
      `bulk:${b.id}:${index}`,
    );
    if ('error' in result) {
      setRow(b.id, index, { ...row, state: 'failed', error: result.error });
      failures.count++;
      if (failures.count >= STOP_AFTER) {
        // Not when a person stopped it in the meantime, or it was the last one.
        const after = bulkById(b.id);
        if (after?.state === 'sending' && after.rows.some((r) => r.state === 'waiting')) {
          setState(b.id, 'stopped', `Stopped: ${STOP_AFTER} emails in a row could not be sent.`);
          tell(b.id);
        }
        continue;
      }
    } else {
      setRow(b.id, index, { ...row, state: 'sent', send: result.id });
      failures.count = 0;
    }
    if (nextBulk()?.rows.some((r) => r.state === 'waiting')) await Bun.sleep(60_000 / perMinute());
  }
}

function finish(b: Bulk) {
  setState(b.id, 'done');
  const left = unsent(b).length;
  log('bulk email', b.id, 'is done:', b.rows.length - left, 'sent,', left, 'not sent');
  if (left) tell(b.id);
  else db.query("UPDATE mail_bulk SET files = '[]' WHERE id = $id").run({ id: b.id });
}

/** Tell the person who sent it that some emails did not go out; they may have left the page. */
function tell(id: number) {
  const b = bulkById(id);
  if (!b) return;
  const person = db
    .query("SELECT id FROM people WHERE lower(username) = $name AND role = 'admin'")
    .get({ name: b.by }) as { id: number } | null;
  if (person)
    void notify(person.id, {
      kind: 'mail',
      key: `bulk:${b.id}:${now()}`,
      title: 'Some emails were not sent',
      body: `${unsent(b).length} of ${b.rows.length} emails of "${b.subject}" did not go out.`,
      url: `/internal/mail/bulk/${b.id}`,
    });
}

/** At the start of the service: what a restart interrupted waits for a person. */
export const resumeBulk = () => interrupted('Stopped because the service restarted.');

function interrupted(note: string) {
  const open = db.query("SELECT * FROM mail_bulk WHERE state IN ('sending', 'stopped')").all();
  for (const stored of open as Stored[]) {
    const b = fromStored(stored)!;
    b.rows.forEach((r, i) => {
      if (r.state !== 'sending') return;
      const send = db
        .query('SELECT id, sent_at FROM mail_sends WHERE key = $key')
        .get({ key: `bulk:${b.id}:${i}` }) as { id: number; sent_at: string | null } | null;
      setRow(
        b.id,
        i,
        send?.sent_at
          ? { ...r, state: 'sent', send: send.id }
          : {
              ...r,
              state: 'unclear',
              error: 'It was going out when the service stopped, so it may have arrived.',
            },
      );
    });
    if (b.state === 'sending') {
      setState(b.id, 'stopped', note);
      log('bulk email', b.id, 'was interrupted');
      tell(b.id);
    }
  }
}
