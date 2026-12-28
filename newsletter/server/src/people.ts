// People with access to /internal: passkey-only accounts that an admin approves.
//
// Anyone can ask for access: they choose a username and create a passkey. They can then sign
// in, but see nothing until an admin approves them. The first admin is approved on the admin
// page (SSH tunnel only); after that, admins approve people on /internal/people.
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, db, now } from './db';

db.exec(`
  CREATE TABLE IF NOT EXISTS people (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    user_handle TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('pending', 'member', 'admin')),
    note TEXT,
    created_at TEXT NOT NULL,
    created_ip TEXT,
    approved_at TEXT,
    approved_by TEXT,
    last_login_at TEXT
  );
  CREATE TABLE IF NOT EXISTS passkeys (
    id TEXT PRIMARY KEY,
    person_id INTEGER NOT NULL REFERENCES people (id) ON DELETE CASCADE,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL,
    transports TEXT,
    backed_up INTEGER,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );
  CREATE TABLE IF NOT EXISTS people_sessions (
    id_hash TEXT PRIMARY KEY,
    person_id INTEGER NOT NULL REFERENCES people (id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
`);

export type Role = 'pending' | 'member' | 'admin';
export type Person = {
  id: number;
  username: string;
  user_handle: string;
  role: Role;
  note: string | null;
  created_at: string;
  created_ip: string | null;
  approved_at: string | null;
  approved_by: string | null;
  last_login_at: string | null;
};
type Passkey = {
  id: string;
  person_id: number;
  public_key: Uint8Array;
  counter: number;
  transports: string | null;
};

const DAY = 24 * 60 * 60 * 1000;
export const SESSION_DAYS = 30;
const CHALLENGE_MS = 5 * 60 * 1000;

// Names people cannot take: "claude" stands for the AI in TODO.md, the others would confuse.
const RESERVED = new Set([
  'claude',
  'admin',
  'admins',
  'root',
  'everyone',
  'all',
  'unassigned',
  'organizers',
  'roar',
  'laion',
]);
export const USERNAME_RULE = '2 to 32 letters, digits, dots, dashes or underscores';
export function checkUsername(raw: string): string | null {
  const name = raw.trim();
  if (!/^[a-z0-9][a-z0-9._-]{1,31}$/i.test(name)) return null;
  return RESERVED.has(name.toLowerCase()) ? null : name;
}

const hash = (value: string) => createHash('sha256').update(value).digest('base64url');

// ---- Queries ----

export const personById = (id: number) =>
  db.query('SELECT * FROM people WHERE id = $id').get({ id }) as Person | null;
export const personByName = (username: string) =>
  db.query('SELECT * FROM people WHERE username = $username').get({ username }) as Person | null;
export const allPeople = () =>
  db
    .query(
      `SELECT p.*, (SELECT count(*) FROM passkeys k WHERE k.person_id = p.id) AS passkeys
       FROM people p ORDER BY p.role = 'pending' DESC, p.username`,
    )
    .all() as (Person & { passkeys: number })[];
export const approvedNames = () =>
  (
    db.query("SELECT username FROM people WHERE role != 'pending' ORDER BY username").all() as {
      username: string;
    }[]
  ).map((r) => r.username);
export const pendingCount = () =>
  (db.query("SELECT count(*) AS n FROM people WHERE role = 'pending'").get() as { n: number }).n;
const adminCount = () =>
  (db.query("SELECT count(*) AS n FROM people WHERE role = 'admin'").get() as { n: number }).n;

export function setRole(id: number, role: Role, by: string): string | null {
  const person = personById(id);
  if (!person) return 'That person no longer exists.';
  if (person.role === 'admin' && role !== 'admin' && adminCount() <= 1)
    return 'There must always be at least one admin.';
  db.query(
    `UPDATE people SET role = $role,
       approved_at = CASE WHEN role = 'pending' AND $role != 'pending' THEN $at ELSE approved_at END,
       approved_by = CASE WHEN role = 'pending' AND $role != 'pending' THEN $by ELSE approved_by END
     WHERE id = $id`,
  ).run({ id, role, at: now(), by });
  if (role !== 'admin') endMailKey(id); // the mailbox is for admins only
  return null;
}

export function removePerson(id: number): string | null {
  const person = personById(id);
  if (!person) return null;
  if (person.role === 'admin' && adminCount() <= 1)
    return 'There must always be at least one admin.';
  db.query('DELETE FROM people WHERE id = $id').run({ id });
  return null;
}

// ---- Sessions: a random id in a cookie; only its hash is stored ----

export function startSession(personId: number) {
  const id = randomBytes(32).toString('base64url');
  db.query(
    `INSERT INTO people_sessions (id_hash, person_id, created_at, expires_at)
     VALUES ($h, $p, $c, $e)`,
  ).run({
    h: hash(id),
    p: personId,
    c: now(),
    e: new Date(Date.now() + SESSION_DAYS * DAY).toISOString(),
  });
  db.query('UPDATE people SET last_login_at = $t WHERE id = $id').run({ t: now(), id: personId });
  return id;
}

export function sessionPerson(id: string | null): Person | null {
  if (!id) return null;
  const row = db
    .query(
      `SELECT p.* FROM people_sessions s JOIN people p ON p.id = s.person_id
       WHERE s.id_hash = $h AND s.expires_at > $t`,
    )
    .get({ h: hash(id), t: now() }) as Person | null;
  return row;
}

export const endSession = (id: string | null) => {
  if (id) db.query('DELETE FROM people_sessions WHERE id_hash = $h').run({ h: hash(id) });
};
setInterval(
  () => {
    db.query('DELETE FROM people_sessions WHERE expires_at < $t').run({ t: now() });
  },
  60 * 60 * 1000,
);

// ---- WebAuthn ----

export type Party = { rpID: string; origin: string };

type Challenge =
  | { kind: 'signup'; username: string; note: string; handle: string; ip: string; expires: number }
  | { kind: 'add'; personId: number; expires: number }
  | { kind: 'login'; expires: number };
const challenges = new Map<string, Challenge>();
setInterval(() => {
  const t = Date.now();
  for (const [key, c] of challenges) if (c.expires < t) challenges.delete(key);
}, 60 * 1000);

// The challenge a response answers, read from its clientDataJSON, so it can be looked up.
function challengeOf(response: { response?: { clientDataJSON?: unknown } }) {
  try {
    const raw = String(response?.response?.clientDataJSON ?? '');
    const data = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      challenge?: unknown;
    };
    return typeof data.challenge === 'string' ? data.challenge : '';
  } catch {
    return '';
  }
}

function takeChallenge(response: unknown) {
  const key = challengeOf(response as { response?: { clientDataJSON?: unknown } });
  const entry = key ? challenges.get(key) : undefined;
  if (key) challenges.delete(key); // one use only
  return entry && entry.expires > Date.now() ? { key, entry } : null;
}

const rpName = 'LAION ROAR internal';

function creationOptions(
  party: Party,
  username: string,
  handle: string,
  exclude: { id: string; transports?: string[] }[] = [],
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  return generateRegistrationOptions({
    rpName,
    rpID: party.rpID,
    userName: username,
    userDisplayName: username,
    userID: Buffer.from(handle, 'base64url'),
    attestationType: 'none',
    excludeCredentials: exclude,
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
}

/** Step 1 of asking for access: options for creating a passkey for a new username. */
export async function signupOptions(party: Party, username: string, note: string, ip: string) {
  if (personByName(username)) return { error: 'That username is taken. Choose another one.' };
  const handle = randomBytes(16).toString('base64url');
  const options = await creationOptions(party, username, handle);
  challenges.set(options.challenge, {
    kind: 'signup',
    username,
    note: note.slice(0, 300),
    handle,
    ip,
    expires: Date.now() + CHALLENGE_MS,
  });
  return { options };
}

/** Options for adding another passkey (another device) to a signed-in person. */
export async function addPasskeyOptions(party: Party, person: Person) {
  const existing = db
    .query('SELECT id, transports FROM passkeys WHERE person_id = $id')
    .all({ id: person.id }) as { id: string; transports: string | null }[];
  const options = await creationOptions(
    party,
    person.username,
    person.user_handle,
    existing.map((k) => ({
      id: k.id,
      transports: k.transports ? JSON.parse(k.transports) : undefined,
    })),
  );
  challenges.set(options.challenge, {
    kind: 'add',
    personId: person.id,
    expires: Date.now() + CHALLENGE_MS,
  });
  return { options };
}

/** Step 2: check the new passkey. Creates the person (pending) or adds the passkey. */
export async function finishRegistration(
  party: Party,
  response: RegistrationResponseJSON,
  signedIn: Person | null,
): Promise<{ person: Person } | { error: string }> {
  const taken = takeChallenge(response);
  if (!taken || taken.entry.kind === 'login')
    return { error: 'This attempt expired. Please try again.' };
  const { entry } = taken;
  if (entry.kind === 'add' && signedIn?.id !== entry.personId)
    return { error: 'Sign in again, then add the passkey.' };
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: taken.key,
      expectedOrigin: party.origin,
      expectedRPID: party.rpID,
      requireUserVerification: true,
    });
  } catch (error) {
    return { error: `The passkey could not be checked: ${(error as Error).message}` };
  }
  if (!verification.verified) return { error: 'The passkey could not be checked.' };
  const { credential, credentialBackedUp } = verification.registrationInfo;
  if (db.query('SELECT 1 FROM passkeys WHERE id = $id').get({ id: credential.id }))
    return { error: 'This passkey is already registered.' };

  let personId: number;
  if (entry.kind === 'signup') {
    if (personByName(entry.username))
      return { error: 'That username was just taken. Choose another one.' };
    const result = db
      .query(
        `INSERT INTO people (username, user_handle, role, note, created_at, created_ip)
         VALUES ($u, $h, 'pending', $n, $c, $ip)`,
      )
      .run({ u: entry.username, h: entry.handle, n: entry.note || null, c: now(), ip: entry.ip });
    personId = Number(result.lastInsertRowid);
  } else {
    personId = entry.personId;
  }
  db.query(
    `INSERT INTO passkeys (id, person_id, public_key, counter, transports, backed_up, created_at)
     VALUES ($id, $p, $k, $c, $t, $b, $at)`,
  ).run({
    id: credential.id,
    p: personId,
    k: credential.publicKey,
    c: credential.counter,
    t: credential.transports ? JSON.stringify(credential.transports) : null,
    b: credentialBackedUp ? 1 : 0,
    at: now(),
  });
  const person = personById(personId);
  return person ? { person } : { error: 'Something went wrong. Please try again.' };
}

/** Options for signing in: any passkey of this site (the browser offers the saved ones). */
export async function loginOptions(party: Party): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const options = await generateAuthenticationOptions({
    rpID: party.rpID,
    userVerification: 'required',
  });
  challenges.set(options.challenge, { kind: 'login', expires: Date.now() + CHALLENGE_MS });
  return options;
}

export async function finishLogin(
  party: Party,
  response: AuthenticationResponseJSON,
): Promise<{ person: Person } | { error: string }> {
  const taken = takeChallenge(response);
  if (!taken || taken.entry.kind !== 'login')
    return { error: 'This attempt expired. Please try again.' };
  const key = db
    .query('SELECT * FROM passkeys WHERE id = $id')
    .get({ id: String(response?.id ?? '') }) as Passkey | null;
  if (!key) return { error: 'This passkey is not registered here. Ask for access first.' };
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: taken.key,
      expectedOrigin: party.origin,
      expectedRPID: party.rpID,
      requireUserVerification: true,
      credential: {
        id: key.id,
        publicKey: new Uint8Array(key.public_key),
        counter: key.counter,
        transports: key.transports ? JSON.parse(key.transports) : undefined,
      },
    });
  } catch (error) {
    return { error: `The passkey could not be checked: ${(error as Error).message}` };
  }
  if (!verification.verified) return { error: 'The passkey could not be checked.' };
  db.query('UPDATE passkeys SET counter = $c, last_used_at = $t WHERE id = $id').run({
    c: verification.authenticationInfo.newCounter,
    t: now(),
    id: key.id,
  });
  const person = personById(key.person_id);
  return person ? { person } : { error: 'This account no longer exists.' };
}

// ---- Agent links: a read-only briefing at /internal?token=…, for the person's own AI assistant ----
// Off until the person makes one; "new link" replaces it, "turn off" removes it, and it ends with
// the person (ON DELETE CASCADE, and only approved people). The token is an HMAC of a random nonce
// with the key in DATA_DIR/agent-link-key, so the overview can show it again although only its
// hash is stored.
db.exec(`
  CREATE TABLE IF NOT EXISTS agent_links (
    person_id INTEGER PRIMARY KEY REFERENCES people (id) ON DELETE CASCADE,
    nonce TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    used_at TEXT
  );
`);
const agentKeyFile = join(dataDir, 'agent-link-key');
if (!existsSync(agentKeyFile))
  writeFileSync(agentKeyFile, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 });
const agentKey = readFileSync(agentKeyFile, 'utf8').trim();
const agentToken = (personId: number, nonce: string) =>
  createHmac('sha256', agentKey).update(`agent:${personId}:${nonce}`).digest('base64url');

export type AgentLink = { token: string; created_at: string; used_at: string | null };
export function agentLink(personId: number): AgentLink | null {
  const row = db
    .query('SELECT nonce, created_at, used_at FROM agent_links WHERE person_id = $p')
    .get({ p: personId }) as { nonce: string; created_at: string; used_at: string | null } | null;
  return row
    ? { token: agentToken(personId, row.nonce), created_at: row.created_at, used_at: row.used_at }
    : null;
}
/** Make the person's agent link, or a new one (the old one stops working). */
export function makeAgentLink(personId: number) {
  const nonce = randomBytes(16).toString('base64url');
  db.query(
    `INSERT INTO agent_links (person_id, nonce, token_hash, created_at) VALUES ($p, $n, $h, $t)
     ON CONFLICT (person_id) DO UPDATE SET nonce = $n, token_hash = $h, created_at = $t, used_at = NULL`,
  ).run({ p: personId, n: nonce, h: hash(agentToken(personId, nonce)), t: now() });
}
export const endAgentLink = (personId: number) =>
  db.query('DELETE FROM agent_links WHERE person_id = $p').run({ p: personId });
/** The approved person an agent link belongs to (the use is noted), or null. */
export function agentPerson(token: string): Person | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const person = db
    .query(
      `SELECT p.* FROM agent_links a JOIN people p ON p.id = a.person_id
       WHERE a.token_hash = $h AND p.role != 'pending'`,
    )
    .get({ h: hash(token) }) as Person | null;
  if (person)
    db.query('UPDATE agent_links SET used_at = $t WHERE person_id = $p').run({
      t: now(),
      p: person.id,
    });
  return person;
}

// ---- Mail keys: an admin's AI agent reads the shared mailbox and writes there (mailpages.ts) ----
// Separate from the agent link, which many assistants may already have: off until the admin makes
// one, for admins only (gone when they stop being one), and either "send" or "draft" (what the
// agent writes then waits on the Mail page until a person sends it).
db.exec(`
  CREATE TABLE IF NOT EXISTS mail_keys (
    person_id INTEGER PRIMARY KEY REFERENCES people (id) ON DELETE CASCADE,
    nonce TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    mode TEXT NOT NULL CHECK (mode IN ('send', 'draft')),
    created_at TEXT NOT NULL,
    used_at TEXT
  );
`);
const mailToken = (personId: number, nonce: string) =>
  createHmac('sha256', agentKey).update(`mail:${personId}:${nonce}`).digest('base64url');

export type MailKeyMode = 'send' | 'draft';
export type MailKey = AgentLink & { mode: MailKeyMode };
export function mailKey(personId: number): MailKey | null {
  const row = db
    .query('SELECT nonce, mode, created_at, used_at FROM mail_keys WHERE person_id = $p')
    .get({ p: personId }) as (Omit<MailKey, 'token'> & { nonce: string }) | null;
  if (!row) return null;
  const { nonce, ...rest } = row;
  return { token: mailToken(personId, nonce), ...rest };
}
/** Make the admin's mail key, or a new one (the old one stops working). */
export function makeMailKey(personId: number, mode: MailKeyMode) {
  const nonce = randomBytes(16).toString('base64url');
  db.query(
    `INSERT INTO mail_keys (person_id, nonce, token_hash, mode, created_at) VALUES ($p, $n, $h, $m, $t)
     ON CONFLICT (person_id) DO UPDATE SET nonce = $n, token_hash = $h, mode = $m, created_at = $t, used_at = NULL`,
  ).run({ p: personId, n: nonce, h: hash(mailToken(personId, nonce)), m: mode, t: now() });
}
export function endMailKey(personId: number) {
  db.query('DELETE FROM mail_keys WHERE person_id = $p').run({ p: personId });
}
/** The admin a mail key belongs to and what it may do (the use is noted), or null. */
export function mailKeyPerson(token: string): { person: Person; mode: MailKeyMode } | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = db
    .query(
      `SELECT k.person_id, k.mode FROM mail_keys k JOIN people p ON p.id = k.person_id
       WHERE k.token_hash = $h AND p.role = 'admin'`,
    )
    .get({ h: hash(token) }) as { person_id: number; mode: MailKeyMode } | null;
  const person = row && personById(row.person_id);
  if (!row || !person) return null;
  db.query('UPDATE mail_keys SET used_at = $t WHERE person_id = $p').run({
    t: now(),
    p: person.id,
  });
  return { person, mode: row.mode };
}
