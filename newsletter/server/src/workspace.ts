// The internal workspace: a small private git repository with TODO.md and HISTORY.md.
//
// It lives in DATA_DIR/internal on the server. /internal reads the files from there and commits
// every change made on the page, with the signed-in person as the author. Organizers clone it
// over SSH into the git-ignored internal/ folder of the website repository, edit the files there
// (by hand or with Claude) and push; the push updates the files here directly
// (receive.denyCurrentBranch = updateInstead). See README.md, "Internal area".
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './db';

export const workspaceDir = process.env.WORKSPACE_DIR ?? join(dataDir, 'internal');
export const FILES = ['TODO.md', 'HISTORY.md'] as const;
export type WorkspaceFile = (typeof FILES)[number];

const env = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: dataDir, // the service has no home directory
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  LANG: 'C.UTF-8',
};

function git(args: string[], extraEnv: Record<string, string> = {}) {
  const result = Bun.spawnSync(['git', ...args], {
    cwd: workspaceDir,
    env: { ...env, ...extraEnv },
  });
  const out = result.stdout.toString();
  if (result.exitCode !== 0)
    throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim() || out.trim()}`);
  return out;
}

const TODO_START = `# ROAR 2027 tasks

Who does what for LAION ROAR 2027. Edited on https://news.laion.ai/internal/tasks and in the
internal/ folder of the website repository; both are the same file.

A task is one line: \`- [ ] What to do @name due:2027-01-31\`. Done: \`- [x] … done:2026-12-10\`.
\`@name\` is the username of the person doing it (\`@claude\` for Claude), and there can be
several. Group tasks under \`##\` headings.

Comments go on indented lines under their task: \`  - name, 2026-12-10: what happened\`. An
\`@name\` in a comment mentions that person; they get a notification.

## Organizing
`;

const HISTORY_START = `# ROAR 2027 history

How LAION ROAR 2027 was built, stage by stage, and who did what. Private.
`;

export function initWorkspace() {
  if (existsSync(join(workspaceDir, '.git'))) return;
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'receive.denyCurrentBranch', 'updateInstead']);
  git(['config', 'user.name', 'ROAR internal']);
  git(['config', 'user.email', 'internal@news.laion.ai']);
  writeFileSync(join(workspaceDir, 'TODO.md'), TODO_START);
  writeFileSync(join(workspaceDir, 'HISTORY.md'), HISTORY_START);
  git(['add', '--', ...FILES]);
  git(['commit', '-q', '-m', 'Start the internal workspace']);
}

export const read = (file: WorkspaceFile) => {
  try {
    return readFileSync(join(workspaceDir, file), 'utf8');
  } catch {
    return '';
  }
};
export const version = (text: string) =>
  createHash('sha256').update(text).digest('hex').slice(0, 16);

// One change at a time, so two people saving at once cannot lose an edit.
let queue: Promise<unknown> = Promise.resolve();

/**
 * Change a file and commit it with `author` as its author. `change` gets the current text and
 * returns the new text, or a string error. Nothing is written when the text stays the same.
 */
export function update(
  file: WorkspaceFile,
  author: string,
  message: string | (() => string), // a function is called after `change`
  change: (text: string) => string | { error: string },
): Promise<{ ok: true } | { error: string }> {
  const run = async () => {
    const current = read(file);
    const next = change(current);
    if (typeof next !== 'string') return next;
    if (next === current) return { ok: true as const };
    writeFileSync(join(workspaceDir, file), next.endsWith('\n') ? next : `${next}\n`);
    const subject = (typeof message === 'function' ? message() : message).slice(0, 200);
    try {
      git(['add', '--', file]);
      git(['commit', '-q', '-m', subject, '--author', `${author} <${author}@news.laion.ai>`]);
    } catch (error) {
      writeFileSync(join(workspaceDir, file), current); // keep the files and git in step
      return { error: (error as Error).message };
    }
    return { ok: true as const };
  };
  const result = queue.then(run, run);
  queue = result.catch(() => undefined);
  return result;
}

/** Today's date in Berlin, as YYYY-MM-DD: the organizers' day, for done: dates and comments. */
export const berlinDay = (at = new Date()) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Berlin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);

// ---- History, for notifications ----

export const head = () => {
  try {
    return git(['rev-parse', 'HEAD']).trim();
  } catch {
    return '';
  }
};

/** Commits after `from` that change TODO.md, oldest first (merges left out: their sides count). */
export function commitsSince(from: string) {
  try {
    return git([
      'log',
      '--reverse',
      '--no-merges',
      '--format=%H%x1f%P%x1f%an',
      `${from}..HEAD`,
      '--',
      'TODO.md',
    ])
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash = '', parents = '', author = ''] = line.split('\x1f');
        return { hash, parent: parents.split(' ')[0] ?? '', author };
      });
  } catch {
    return []; // `from` is gone (history rewritten): start again from now
  }
}

export function fileAt(rev: string, file: WorkspaceFile) {
  if (!rev) return '';
  try {
    return git(['show', `${rev}:${file}`]);
  } catch {
    return '';
  }
}

export type Change = { hash: string; author: string; at: string; subject: string };
export function recentChanges(limit = 30): Change[] {
  try {
    return git(['log', `-n${limit}`, '--format=%h%x1f%an%x1f%aI%x1f%s'])
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash = '', author = '', at = '', subject = ''] = line.split('\x1f');
        return { hash, author, at, subject };
      });
  } catch {
    return [];
  }
}

// ---- TODO.md ----

export type Comment = {
  line: number;
  author: string | null; // null for a note written by hand without "name, date:"
  agent: boolean; // written through the author's agent link: "name (agent), date: text"
  date: string | null;
  text: string;
};

export type Task = {
  id: string; // from the text, for links to the task
  line: number; // index in the file's lines
  section: string;
  depth: number;
  indent: string;
  done: boolean;
  text: string; // without @names and dates
  who: string[];
  due: string | null;
  doneOn: string | null;
  raw: string;
  comments: Comment[];
};

const TASK = /^(\s*)[-*] \[( |x|X)\]\s+(.*)$/;
const DATE = /\b(due|done):(\d{4}-\d{2}-\d{2})\b/g;
// `@name` at the start of a word is a username. An @ inside a word, as in an email address
// (someone@example.org), is plain text: no mention, nobody on the task.
const WHO = /(^|\s)@([a-z0-9][a-z0-9._-]*)(?![a-z0-9._-]*@)/gi;
// A comment: an indented list item under a task that is not itself a task.
const NOTE = /^(\s+)[-*]\s+(?!\[[ xX]\]\s)(.+)$/;
// "name, date: text", or "name (agent), date: text" for a comment written through the person's
// agent link.
const SIGNED = /^([a-z0-9][a-z0-9._-]{1,31})(\s+\(agent\))?,\s*(\d{4}-\d{2}-\d{2}):\s*(.*)$/i;
const width = (ws: string) => ws.replace(/\t/g, '  ').length;

/** The @names in a piece of text, lower case. */
export const mentions = (text: string) => [
  ...new Set([...text.matchAll(WHO)].map((w) => (w[2] ?? '').replace(/[.]+$/, '').toLowerCase())),
];

export function parseTasks(text: string) {
  const lines = text.split('\n');
  const tasks: Task[] = [];
  const sections: string[] = [];
  let section = '';
  let open: Task[] = []; // the tasks that a comment on the next lines can belong to
  lines.forEach((raw, line) => {
    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(raw);
    if (heading?.[1]) {
      if (raw.startsWith('## ')) {
        section = heading[1];
        sections.push(section);
      }
      open = [];
      return;
    }
    const m = TASK.exec(raw);
    if (!m) {
      const note = NOTE.exec(raw);
      if (note) {
        const at = width(note[1] ?? '');
        const task = [...open].reverse().find((t) => width(t.indent) < at);
        if (task) {
          const signed = SIGNED.exec((note[2] ?? '').trim());
          task.comments.push({
            line,
            author: signed ? (signed[1] ?? '').toLowerCase() : null,
            agent: !!signed?.[2],
            date: signed?.[3] ?? null,
            text: (signed ? (signed[4] ?? '') : (note[2] ?? '')).trim(),
          });
        }
      } else if (raw.trim() && !/^\s/.test(raw)) {
        open = [];
      }
      return;
    }
    const body = m[3] ?? '';
    const who = [...body.matchAll(WHO)].map((w) => (w[2] ?? '').replace(/[.]+$/, ''));
    let due: string | null = null;
    let doneOn: string | null = null;
    for (const d of body.matchAll(DATE)) {
      if (d[1] === 'due') due = d[2] ?? null;
      else doneOn = d[2] ?? null;
    }
    const clean = body
      .replace(DATE, '')
      .replace(WHO, '$1')
      .replace(/\s{2,}/g, ' ')
      .trim();
    const task: Task = {
      id: version(clean.toLowerCase()).slice(0, 8),
      line,
      section,
      depth: Math.floor(width(m[1] ?? '') / 2),
      indent: m[1] ?? '',
      done: m[2] !== ' ',
      text: clean,
      who: [...new Set(who.map((w) => w.toLowerCase()))],
      due,
      doneOn,
      raw,
      comments: [],
    };
    tasks.push(task);
    open = open.filter((t) => width(t.indent) < width(task.indent));
    open.push(task);
  });
  return { tasks, sections, lines };
}

export const lineVersion = (raw: string) => version(raw).slice(0, 10);

const CHANGED = 'The task list changed in the meantime. Here is the new version; try again.';

/**
 * Find the task the page showed: on `line` if that line is unchanged, otherwise the one task
 * whose line is still exactly what the page showed (lines above it may have moved).
 */
function locate(lines: string[], line: number, expected: string) {
  if (lines[line] !== undefined && lineVersion(lines[line]) === expected && TASK.test(lines[line]))
    return line;
  const found = lines.flatMap((raw, i) =>
    TASK.test(raw) && lineVersion(raw) === expected ? [i] : [],
  );
  return found.length === 1 ? (found[0] ?? -1) : -1;
}

/** One line of text for a comment: no line breaks, no runaway length. */
export const cleanComment = (text: string | undefined) =>
  (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);

const taskAt = (lines: string[], at: number) =>
  parseTasks(lines.join('\n')).tasks.find((t) => t.line === at);

/** Put a comment under the task on `at`, after the comments it already has. */
function insertComment(lines: string[], at: number, author: string, comment: string) {
  const task = taskAt(lines, at);
  const after = task?.comments.at(-1)?.line ?? at;
  lines.splice(after + 1, 0, `${task?.indent ?? ''}  - ${author}, ${berlinDay()}: ${comment}`);
}

/** Tick or untick the task; when ticking, `note` (what happened) is added as a comment. */
export function toggleTask(
  text: string,
  line: number,
  expected: string,
  note?: { author: string; text: string },
) {
  const lines = text.split('\n');
  const at = locate(lines, line, expected);
  if (at < 0) return { error: CHANGED };
  const m = TASK.exec(lines[at] ?? '')!;
  const done = m[2] !== ' ';
  let body = (m[3] ?? '').replace(/\s*\bdone:\d{4}-\d{2}-\d{2}\b/g, '');
  if (!done) body = `${body} done:${berlinDay()}`;
  lines[at] = `${m[1]}- [${done ? ' ' : 'x'}] ${body}`;
  if (!done && note?.text) insertComment(lines, at, note.author, note.text);
  return { text: lines.join('\n'), task: taskAt(lines, at)!, done: !done };
}

/** Set the task's deadline (`due` as YYYY-MM-DD) or remove it (null). */
export function setDue(text: string, line: number, expected: string, due: string | null) {
  const lines = text.split('\n');
  const at = locate(lines, line, expected);
  if (at < 0) return { error: CHANGED };
  const m = TASK.exec(lines[at] ?? '')!;
  let body = (m[3] ?? '').replace(/\s*\bdue:\d{4}-\d{2}-\d{2}\b/g, '');
  if (due) {
    const doneAt = body.search(/\sdone:\d{4}/);
    body =
      doneAt > 0
        ? `${body.slice(0, doneAt)} due:${due}${body.slice(doneAt)}`
        : `${body} due:${due}`;
  }
  lines[at] = `${m[1]}- [${m[2]}] ${body}`;
  return { text: lines.join('\n'), task: taskAt(lines, at)! };
}

/** A name as `@name` can carry it (see WHO): letters, digits, dots, dashes, underscores. */
export const isName = (name: string) =>
  /^[a-z0-9][a-z0-9._-]{0,31}$/.test(name) && !name.endsWith('.');

/**
 * Set who does the task: the `@names` that stay keep their place in the line, names taken off
 * are removed, new ones go before the dates.
 */
export function setWho(text: string, line: number, expected: string, names: string[]) {
  const lines = text.split('\n');
  const at = locate(lines, line, expected);
  if (at < 0) return { error: CHANGED };
  const m = TASK.exec(lines[at] ?? '')!;
  const want = [...new Set(names.map((n) => n.toLowerCase()))];
  const kept = new Set<string>();
  let body = (m[3] ?? '').replace(WHO, (all, before: string, name: string) => {
    const n = name.replace(/[.]+$/, '').toLowerCase();
    if (want.includes(n) && !kept.has(n)) {
      kept.add(n);
      return all;
    }
    return before;
  });
  body = body.replace(/\s{2,}/g, ' ').trim();
  const add = want
    .filter((n) => !kept.has(n))
    .map((n) => `@${n}`)
    .join(' ');
  if (add) {
    const dateAt = body.search(/\s(due|done):\d{4}/);
    body = dateAt > 0 ? `${body.slice(0, dateAt)} ${add}${body.slice(dateAt)}` : `${body} ${add}`;
  }
  lines[at] = `${m[1]}- [${m[2]}] ${body}`;
  return { text: lines.join('\n'), task: taskAt(lines, at)! };
}

/** A real calendar day as YYYY-MM-DD, within reason (2020–2099). */
export const isDay = (value: string) =>
  /^20[2-9]\d-\d{2}-\d{2}$/.test(value) &&
  new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) === value;

/** Add `@name` to the task (taking it on). */
export function assignTask(text: string, line: number, expected: string, name: string) {
  const lines = text.split('\n');
  const at = locate(lines, line, expected);
  if (at < 0) return { error: CHANGED };
  const raw = lines[at] ?? '';
  if (!new RegExp(`(^|\\s)@${name.replace(/[.]/g, '\\.')}(\\s|$)`, 'i').test(raw)) {
    const dateAt = raw.search(/\s(due|done):\d{4}/);
    lines[at] =
      dateAt > 0 ? `${raw.slice(0, dateAt)} @${name}${raw.slice(dateAt)}` : `${raw} @${name}`;
  }
  return { text: lines.join('\n'), task: taskAt(lines, at)! };
}

/** Take `name` off the task; the others on it stay. */
export function unassignTask(text: string, line: number, expected: string, name: string) {
  const lines = text.split('\n');
  const at = locate(lines, line, expected);
  if (at < 0) return { error: CHANGED };
  const who = taskAt(lines, at)!.who.filter((w) => w !== name.toLowerCase());
  return setWho(text, at, expected, who);
}

/** Add a comment by `author` under the task. */
export function addComment(
  text: string,
  line: number,
  expected: string,
  author: string,
  comment: string,
) {
  const lines = text.split('\n');
  const at = locate(lines, line, expected);
  if (at < 0) return { error: CHANGED };
  insertComment(lines, at, author, comment);
  return { text: lines.join('\n'), task: taskAt(lines, at)! };
}

/** Add a task at the end of `section` (created at the end of the file if new). */
export function addTask(text: string, section: string, line: string) {
  const lines = text.replace(/\n+$/, '').split('\n');
  const heading = lines.findIndex((l) => /^##\s+(.+?)\s*#*$/.exec(l)?.[1] === section);
  if (heading < 0) return `${lines.join('\n')}\n\n## ${section}\n\n${line}\n`;
  let end = heading + 1;
  for (let i = heading + 1; i < lines.length && !/^##?\s/.test(lines[i] ?? ''); i++)
    if ((lines[i] ?? '').trim()) end = i + 1;
  if (end === heading + 1) {
    lines.splice(end, 0, '', line);
  } else {
    lines.splice(end, 0, line);
  }
  return `${lines.join('\n')}\n`;
}
