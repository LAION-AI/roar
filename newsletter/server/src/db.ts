// Storage: one SQLite file in DATA_DIR, plus the admin token next to it.
import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const dataDir = process.env.DATA_DIR ?? 'data';
mkdirSync(dataDir, { recursive: true, mode: 0o700 });

export const db = new Database(join(dataDir, 'news.db'), { create: true, strict: true });
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS subscribers (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE COLLATE NOCASE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'unsubscribed')),
    token TEXT NOT NULL UNIQUE,
    source TEXT,
    created_at TEXT NOT NULL,
    signup_ip TEXT,
    confirm_sent_at TEXT,
    confirmed_at TEXT,
    confirm_ip TEXT,
    unsubscribed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS mailings (
    id INTEGER PRIMARY KEY,
    subject TEXT NOT NULL,
    html TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'sending', 'sent', 'stopped')),
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE TABLE IF NOT EXISTS deliveries (
    mailing_id INTEGER NOT NULL REFERENCES mailings (id) ON DELETE CASCADE,
    subscriber_id INTEGER NOT NULL REFERENCES subscribers (id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('sent', 'failed')),
    error TEXT,
    at TEXT NOT NULL,
    PRIMARY KEY (mailing_id, subscriber_id)
  );
`);

// Mailings written as text keep their fields (JSON) in `source`, so they stay editable as text.
const mailingColumns = db.query('PRAGMA table_info(mailings)').all() as { name: string }[];
if (!mailingColumns.some((c) => c.name === 'source'))
  db.exec('ALTER TABLE mailings ADD COLUMN source TEXT');

export const now = () => new Date().toISOString();
export const newToken = () => randomBytes(24).toString('base64url');

// The admin token is created once and only ever read from this file.
const tokenFile = join(dataDir, 'admin-token');
if (!existsSync(tokenFile)) writeFileSync(tokenFile, `${newToken()}\n`, { mode: 0o600 });
export const adminToken = readFileSync(tokenFile, 'utf8').trim();
export const adminTokenFile = tokenFile;

// ---- Settings ----

export const defaultSettings = {
  smtp_host: 'webtop.vra.ro',
  smtp_port: '587',
  smtp_security: 'starttls', // 'starttls' (port 587), 'tls' (port 465) or 'none'
  smtp_user: 'news@laion.ai',
  smtp_pass: '',
  from_name: 'LAION ROAR 2027',
  from_email: 'news@laion.ai',
  reply_to: 'roar@laion.ai',
  public_url: 'https://news.laion.ai',
  site_url: 'https://roar.laion.ai',
  rate_per_minute: '10',
  // The shared mailbox admins read and answer on /internal/mail (mailbox.ts). It sends through the
  // mail server above, with its own login; box_address is also the username.
  box_address: 'roar@laion.ai',
  box_name: 'LAION ROAR 2027',
  box_pass: '',
  imap_host: 'webtop.vra.ro',
  imap_port: '993',
  imap_security: 'tls', // 'tls' (port 993), 'starttls' (port 143) or 'none'
};
export type Settings = typeof defaultSettings;
export type SettingKey = keyof Settings;

export function getSettings(): Settings {
  const rows = db.query('SELECT key, value FROM settings').all() as {
    key: string;
    value: string;
  }[];
  const settings = { ...defaultSettings };
  for (const row of rows) {
    if (row.key in settings) settings[row.key as SettingKey] = row.value;
  }
  return settings;
}

export function saveSettings(values: Partial<Settings>) {
  const upsert = db.query(
    'INSERT INTO settings (key, value) VALUES ($key, $value) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  );
  db.transaction(() => {
    for (const [key, value] of Object.entries(values)) {
      if (key in defaultSettings && value !== undefined) upsert.run({ key, value });
    }
  })();
}

// ---- Subscribers ----

export type Subscriber = {
  id: number;
  email: string;
  status: 'pending' | 'confirmed' | 'unsubscribed';
  token: string;
  source: string | null;
  created_at: string;
  signup_ip: string | null;
  confirm_sent_at: string | null;
  confirmed_at: string | null;
  confirm_ip: string | null;
  unsubscribed_at: string | null;
};

export const findByEmail = (email: string) =>
  db.query('SELECT * FROM subscribers WHERE email = $email').get({ email }) as Subscriber | null;

export const findByToken = (token: string) =>
  db.query('SELECT * FROM subscribers WHERE token = $token').get({ token }) as Subscriber | null;

export function counts() {
  const rows = db.query('SELECT status, COUNT(*) AS n FROM subscribers GROUP BY status').all() as {
    status: string;
    n: number;
  }[];
  const result = { pending: 0, confirmed: 0, unsubscribed: 0 };
  for (const row of rows) result[row.status as keyof typeof result] = row.n;
  return result;
}

// ---- Mailings ----

export type Mailing = {
  id: number;
  subject: string;
  html: string;
  status: 'draft' | 'sending' | 'sent' | 'stopped';
  /** JSON of the compose fields for a mailing written as text; null for pasted HTML. */
  source: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

export const getMailing = (id: number) =>
  db.query('SELECT * FROM mailings WHERE id = $id').get({ id }) as Mailing | null;

export function deliveryCounts(mailingId: number) {
  const rows = db
    .query('SELECT status, COUNT(*) AS n FROM deliveries WHERE mailing_id = $id GROUP BY status')
    .all({ id: mailingId }) as { status: string; n: number }[];
  const result = { sent: 0, failed: 0 };
  for (const row of rows) result[row.status as keyof typeof result] = row.n;
  return result;
}
