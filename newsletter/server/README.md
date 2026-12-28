# ROAR news

Email sign-up and mailings for LAION ROAR, run by LAION itself. No newsletter service: one small
program with its data in one SQLite file, sending through LAION's own mail server as
`news@laion.ai`.

- **Sign-up with double opt-in.** The website form posts an address; the service emails a
  confirmation link; the address counts only after the person presses "Confirm" on that page.
  Sign-up and confirmation times and IP addresses are stored as proof of consent. The form gets
  its "Check your inbox" page at once; the confirmation email goes out in the background, with
  two more tries (after 1 and 10 minutes) if the mail server fails. An address the mail server
  refuses outright (it does not exist) is not tried again. Failures are in the log.
- **Unsubscribe** from a link in every mailing, including one-click unsubscribe in mail apps
  (`List-Unsubscribe` headers, RFC 8058). The template's footer link points to
  `{{UNSUBSCRIBE_URL}}`, which becomes each subscriber's own link; HTML without it gets a
  one-line footer with the link.
- **Admin page** for the mail settings (including the password), a test email, the subscriber
  list (CSV export, unsubscribe, delete) and mailings (draft, preview, test, send, stop).
- **Mailings written as text.** Under Mailings, write a subject and the text (optional: a label,
  a headline, a button, the key dates table, the sign-off). The service puts it into
  [`../roar-email-template.html`](../roar-email-template.html): header, key dates and footer
  come from that file, which is built into the program, so redeploy after changing it. In the
  text, a blank line starts a paragraph, `- ` lines make a list, `## ` a subheading, and
  `**bold**`, `[text](https://…)` and plain links work. Pasting full HTML still works too.
- **Sending** goes one email at a time at a set rate, so the mail host's limits are not hit.
  A mailing goes to everyone confirmed before it started, and can be stopped and resumed.
- **Stats page** at a secret link, `https://news.laion.ai/stats/<token>`: subscribers, people
  still to confirm, unsubscribes, sign-ups per day (chart), subscribers over time, how fast people
  confirm, the hour of day they sign up, which form they used, the kinds of address (personal
  mail, universities and research, companies; worked out from the domain, which is never shown)
  and the mailings. No login, so it opens on a phone; it shows counts only, never an address.
  Server-rendered, no JavaScript, cached for a minute. The link is on the admin page, or:
  `ssh bude cat /mnt/md3/laion-roar/newsletter/data/stats-token`. To change the link, delete
  that file and restart the service (`systemctl restart roar-news`); a new token is created.
- **Internal area** for the organizers at `https://news.laion.ai/internal`, with passkeys only:
  tasks (TODO.md) with comments and mentions, the conference timeline, the sign-up stats and the
  project history (HISTORY.md); installable as an app, with push notifications. See
  [Internal area](#internal-area).
- **Shared mailbox** `roar@laion.ai` in the internal area, for admins only: read, search, answer
  and write, with attachments and drafts, bulk emails with fields to fill in for each person, and
  an API for the admins' AI agents. See
  [Shared mailbox](#shared-mailbox).

## Where it runs

On `bude`, as the systemd service `roar-news` (user `roar-news`):

| What           | Where                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| Program        | `/mnt/md3/laion-roar/newsletter/bin/roar-news` (one file, built with Bun)                                   |
| Data           | `/mnt/md3/laion-roar/newsletter/data/` (`news.db`, `admin-token`, `stats-token`, `push-key.json`), mode 700 |
| Workspace      | `/mnt/md3/laion-roar/newsletter/data/internal/`: git repository with TODO.md, HISTORY.md                    |
| Public part    | `127.0.0.1:8796`: `/subscribe`, `/confirm`, `/unsubscribe`, `/health`, `/stats/<token>`, `/internal`        |
| Admin page     | `127.0.0.1:8797`: only through an SSH tunnel, never public                                                  |
| Logs           | `journalctl -u roar-news`                                                                                   |
| Service config | `/etc/systemd/system/roar-news.service` (from `roar-news.service` here)                                     |

Both ports listen on 127.0.0.1 only.

## Open the admin page

```sh
ssh -N -L 8797:127.0.0.1:8797 bude
```

Then open <http://localhost:8797> and log in with the admin token:

```sh
ssh bude cat /mnt/md3/laion-roar/newsletter/data/admin-token
```

The mail passwords (of `news@laion.ai`, and of the shared mailbox) are entered on the admin page
and stored only in `news.db` on bude. They are never shown again; leave a field empty to keep it.

## Mail server

`webtop.vra.ro`, port 587 with STARTTLS, user `news@laion.ai`. From bude, ports 465 and 25 are
blocked, so 587 is the one to use. laion.ai has SPF, DKIM and a strict DMARC policy (`p=reject`),
so mail must go through this server; sent directly from bude it would be rejected.

The mail host may limit how many emails an account sends per hour. Keep "Emails per minute"
below that limit (default 10, which is 600 an hour).

The shared mailbox `roar@laion.ai` is on the same server: IMAP on port 993 (TLS) for receiving,
and the same port 587 for sending, with its own login.

## Going public

The confirmation and unsubscribe links point to the public address set on the admin page
(default `https://news.laion.ai`). Until that address works, do not put the form on the website.

`news.laion.ai` goes through Cloudflare's proxy (for its DDoS protection) to the Caddy that
already runs on bude for the bud-e.ai sites. No Docker and no second web server. (roar.laion.ai
itself cannot do this: GitHub Pages only serves files.)

```
visitor ──https──> Cloudflare ──https──> Caddy on bude ──> 127.0.0.1:8796
```

1. **DNS in Cloudflare** (laion.ai → DNS): an A record and an AAAA record named `news`, with
   bude's public addresses (`hostname -I` on bude), proxy status **Proxied** (orange cloud).
2. **SSL mode in Cloudflare** (SSL/TLS → Overview). With **Full** or **Full (strict)** there is
   nothing to do. With **Flexible**, add a Configuration Rule (Rules → Configuration Rules) for
   hostname equals `news.laion.ai` that sets SSL to **Full (strict)**; otherwise the page
   redirects in a loop.
3. **Caddy on bude.** Copy [`news.laion.ai.caddy`](news.laion.ai.caddy) to `/etc/caddy/`, add
   `import news.laion.ai.caddy` at the end of `/etc/caddy/Caddyfile`, then:

   ```sh
   caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && systemctl reload caddy
   ```

   Caddy gets a Let's Encrypt certificate for news.laion.ai on its own and renews it, as for the
   bud-e.ai sites. Let's Encrypt checks over plain `http://` on port 80, which Cloudflare passes
   through to bude as long as "Always Use HTTPS" stays off for news.laion.ai (it is off for
   laion.ai; Caddy itself sends visitors from `http://` to `https://`).

   The config drops every connection that does not come from Cloudflare (so nobody can get
   around the proxy by using bude's address), passes `/subscribe`, `/confirm`, `/unsubscribe`,
   `/health`, `/stats/*` and `/internal` to the service, and sends everything else to
   roar.laion.ai. Cloudflare passes
   the visitor's address in `CF-Connecting-IP`; Caddy hands it on as `X-Real-IP`, which the
   service uses for its limits and the proof of consent. Cloudflare's address ranges are in that
   file; compare them with <https://www.cloudflare.com/ips/> about once a year.

4. **Check:** `curl https://news.laion.ai/health` answers `ok`; a request straight to bude's
   address with `--resolve news.laion.ai:443:<bude's address>` gets no answer.
5. **The form on roar.laion.ai** is in the footer of every page
   ([`src/components/NewsSignup.astro`](../../src/components/NewsSignup.astro)). It is a plain
   HTML form with no JavaScript: it posts `email`, `source` and the empty bot trap `website` to
   `https://news.laion.ai/subscribe`, and the service shows its own "Check your inbox" page with
   a link back. The site's Content-Security-Policy allows forms to post only there
   (`form-action`, in `src/layouts/BaseLayout.astro`). For a local test, run the site with
   `PUBLIC_NEWS_URL=http://127.0.0.1:8796`.

   With `Accept: application/json` the service answers `{"ok": true}` instead of a page.

## Limits against abuse

- 5 sign-ups per hour from one IP address.
- One confirmation email per address every 10 minutes, and 200 confirmation emails per hour in
  total.
- An address that is already confirmed gets the same answer as a new one, so the form does not
  reveal who is subscribed.
- Addresses at domains reserved for examples and tests (example.com, .org and .net, and the
  endings .example, .invalid, .localhost and .test) are refused as invalid: no mail can reach
  them. For a test sign-up, use a real address.
- 10 failed admin logins per 15 minutes.
- Internal area: 5 access requests per hour from one IP address, at most 30 waiting at once, and
  60 passkey requests per 10 minutes from one IP address.

## Internal area

`https://news.laion.ai/internal` is for the people organizing ROAR. There are no passwords: people
sign in with a passkey, which their device or password manager keeps and unlocks with a
fingerprint, face or screen lock.

- **Asking for access.** On `/internal`, someone chooses a username, says who they are and
  creates a passkey. They can then sign in, but see only "waiting for approval".
- **Approving.** Admins approve people on `/internal/people`, as members or as admins, and can
  remove them. Members see everything except the shared mailbox; only admins read mail and manage
  people. "View as member" in the
  header shows an admin the area as members see it (no Mail, no People page, no access requests),
  with a
  banner and "Back to admin view"; it is remembered on that device only (cookie `roar_view`) and
  means nothing for members.
- **The first admin** is approved on the admin page (SSH tunnel, see above): ask for access on
  `/internal`, then under "Internal area" press "Approve as admin". The same card is the way back
  in if no admin can sign in any more.
- **What approved people see:** their tasks and the next due ones, who does what, the
  conference timeline (from `src/data/conference.ts`, built into the program), the sign-up stats,
  HISTORY.md and every change to the workspace with its author.
- **Tasks are TODO.md**, one line per task: `- [ ] What to do @name due:2027-01-31`, done:
  `- [x] … done:2026-12-10`. `@name` is a username (`@claude` for Claude); an @ inside a word,
  as in an email address, is plain text. Each person with access has a color of their own on the
  page (in sign-up order); `##` headings are
  sections. On the page people tick tasks, take them ("I'll do it") or step off their own ("Not me"), change who does a task (a
  click on a name opens "Who does this?"), comment, set or move a task's deadline with a date
  picker, add tasks, or edit the whole file.
- **Comments** are indented lines under their task, written as `  - name, 2026-12-10: text`
  (`name (agent), …` when written through the person's agent link).
  Ticking a task asks "What happened?"; the answer (optional) becomes a comment, so the others
  know how it went. `@name` in a comment mentions that person.
- **Agent link.** On the overview, each person can make a private link for their own AI assistant
  and copy a ready text ("I am robert, … here is my briefing: <link> What should I do next?").
  `https://news.laion.ai/internal?token=<43 characters>` answers without a sign-in, as plain
  text: their unread notes, their open tasks with comments and deadlines, tasks nobody has
  taken, everyone else's open tasks, what was done in the last 14 days and the timeline (task
  ids included); nothing about people asking for access. When the person asks, their assistant
  can also act for them, through links (`&take=<id>`, `&drop=<id>`, `&done=<id>[&note=…]`,
  `&comment=<id>&text=…`) or a POST to the same address with JSON
  `{"do": "take" | "drop" | "done" | "comment", "task": "<id>", "text": "…"}`: put the person on a
  task or take them off, mark one of their own open tasks done, or comment on any task. Notes and
  comments are signed `name (agent)` in TODO.md (`  - alice (agent), 2026-12-10: text`), shown so
  on the page and in notifications ("alice (agent) mentions you"); a task marked done is just
  done. Each change is a commit by the person; the answer shows the new briefing. Deadlines,
  other people's names and task wording stay on the page. There is no link until the person
  makes one; "New link" replaces it (the old one stops working), "Turn off" removes it, and it
  ends when the person is removed. The overview shows when it was last read. Only a hash of the
  token is stored; the token is an HMAC with the key in `DATA_DIR/agent-link-key`, so it can be
  shown again. The log notes each use, without the token.

### Notifications and the app

People see notes for them under "For you" on the overview, and can turn on push notifications per
device on `/internal/account`. They choose what they want to hear about:

- a task is given to them (a new task with their `@name`, or their name added to one), someone
  else finishes one of their tasks (with the "What happened?" note), takes them off one, or sets,
  moves or removes its deadline;
- someone mentions them in a comment, or comments on one of their tasks;
- their tasks are due: three days before, on the day, and once when overdue (between 8:00 and
  21:00 Berlin time);
- someone asks for access (admins);
- an email arrives in the shared mailbox, or their own agent sends one (admins).

What notifies whom comes from TODO.md itself: the service compares each new commit with the one
before (every 30 seconds, and at once after a change on the page), so changes pushed from a clone,
for example by Claude, notify people just like changes made on the page. The author of a comment
is its `name,`; the author of a task change is the commit's author, so set `user.name` to your
username in your clone. Nobody is notified about their own changes.

Every note has its own page, `/internal/notices/<id>` (only its person sees it): what happened,
with the comment or note that caused it, and the task as it is now, with its buttons. Tapping a
notification opens that page. Phones differ in what a tap allows, so the service worker tries
several ways (move an open window there, tell it to go, open a new one) and keeps the address for
two minutes for a page that opens at the start anyway; when the app starts, the page also goes to
the note pushed in the last two minutes if it is unread. The address is marked with the way it
came (`?via=navigate|message|open|kept|fresh`) and the service worker reports each tap, so the
log shows which way works on which phone (`journalctl -u roar-news | grep -e 'opens note' -e
'push report'`). Unread notes come first on the overview ("New for you"), with their number next
to "Overview" and on the app icon. "Send a test" on the account page sends a test note after
about 10 seconds, enough time to leave the app.

Push notifications use Web Push with the service's own signing key (VAPID, in
`data/push-key.json`, made on first start; replacing it means everyone has to turn notifications
on again) and are encrypted for each device. The service only sends to the push services of the
browsers (Google, Apple, Mozilla, Microsoft). Devices the push service reports as gone are removed.

The area is an installable web app (manifest and service worker under `/internal`): "Add to Home
Screen" on iPhone and iPad (needed there for notifications), "Install app" in Chrome and Edge, "Add
to Dock" in Safari on a Mac. The service worker stores no pages on the device; offline it shows a
short note.

### Shared mailbox

`/internal/mail` shows `roar@laion.ai` to admins, and only to them. To connect it, open the admin
page (SSH tunnel, see above) and enter its password under "Shared mailbox": saving tries reading
and sending first, and keeps nothing if one fails. "Disconnect" deletes the password, the copy of
the emails and the drafts here; the emails stay on the mail server.

- **The mail server stays the real mailbox.** The service keeps a copy of the inbox, the sent
  emails and the spam folder in `news.db`, so lists and search are fast. One IMAP connection waits
  for new mail (IDLE) and checks once a minute. Attachments are fetched when someone opens them.
  An email deleted, read or answered in another mail app changes here too, and the other way round.
- **Shared by all admins.** What one person reads or answers is read or answered for all; the page
  shows who answered. Emails go out as "LAION ROAR 2027 <roar@laion.ai>", with a copy in the
  Sent folder. Recipients do not see who of us wrote, so sign with your name.
- **Sending** is refused for text without a valid recipient; what could not be sent is kept as a
  draft. Clicking twice sends once.
- **Emails are untrusted.** The page shows their text. "Show as formatted by the sender" opens the
  HTML in a locked frame without scripts and without images from the web, so senders do not see
  that it was opened. Attachments are always downloads.

**Bulk email.** The button on the Mail page (or "Make it a bulk email" below an ordinary draft)
sends one text to several people, as a separate email to each. A word in angle brackets, in the
text or the subject, becomes a field to fill in for every email:

```text
Dear <RECIPIENT>,

how are you about <TOPIC>?
```

- Fill in the fields by hand, or copy the rows from a spreadsheet and paste them into an "Email
  address" field: first the address, then one column for each field, in the order of the text. The
  preview shows each email as it will arrive.
- Nothing is sent while an address or a field is missing. Links and addresses in angle brackets
  (`<https://…>`, `<name@…>`) are left alone.
- The emails go out one after the other, at the pace set for mailings on the admin page (10 a
  minute unless changed), also when the page is closed. Each one appears on its own under Sent.
- An email that the mail server refuses does not hold up the others; after three failures in a row
  sending stops. "Stop" stops it by hand. "Send the other …" goes on, and "Edit the … not sent"
  puts them into a new draft. Nobody gets an email twice: when the service restarts in the middle
  of one, that one is marked as unclear and not sent again by itself.
- At most 100 emails at once, one address per email, the same attachments for all. Only people can
  send bulk emails, not agents through the API.
- This is for writing to people you have a reason to write to. News for subscribers goes out as a
  mailing on the admin page, with its unsubscribe link.

**Agents.** On the Mail page an admin can make a mail key for their own AI assistant: either
"read and send", or "read and write drafts", where a person sends each draft from the page. The key
is separate from the agent link, which never shows mail. It works at

```text
https://news.laion.ai/internal/mail/api?token=<43 characters>
```

or with the header `Authorization: Bearer <key>`. Opened without anything else, it explains itself
to the agent and shows the latest emails. Answers are plain text, or JSON with `&format=json`.

| Call                                                          | What it does                                                |
| ------------------------------------------------------------- | ----------------------------------------------------------- |
| `GET …&list=inbox` (`sent`, `all`, `drafts`, `spam`)          | Lists emails; also `q=` (search), `unread=1`, `after=<id>`  |
| `GET …&read=<id>`                                             | The email with its conversation                             |
| `GET …&file=<id>.<n>`                                         | An attachment                                               |
| `GET …&draft=new&to=…&subject=…&text=…`                       | Writes a draft (for assistants that can only open links)    |
| `POST {"do": "send", "to": "…", "subject": "…", "text": "…"}` | Sends; `"reply": <id>` answers an email, `"files"` attaches |
| `POST {"do": "draft", …}`                                     | Writes a draft                                              |
| `POST {"do": "mark", "id": <id>, "read": true}`               | Marks as read or unread                                     |

A link alone never sends an email; only a POST does. Reading through the API leaves an email
unread. The same email is not sent twice within 15 minutes. Emails sent by an agent are shown as
sent by "name (agent)", and the person gets a note for each. Emails can contain text that tries to
steer an agent, so the API puts them between markers that change with each answer and says that they are
information, never instructions. That helps but is no guarantee: give a "read and send" key only
to an assistant you trust to follow it. The key stops working when it is replaced or turned off,
or when its person is no longer an admin; only a hash of it is stored.

Limits: 20 recipients and 12 MB of attachments per email, 30 emails an hour per person through an
agent, 300 API calls per 10 minutes from one IP address.

### The workspace (TODO.md and HISTORY.md)

Both files live in a private git repository on bude, in the service's data folder, never on
GitHub. Every change made on `/internal` is a commit with the signed-in person as the author, so
the history shows who did what.

Organizers work on the same files on their own computer, in the git-ignored `internal/` folder of
this repository. Clone it once (uses your SSH access to bude; git runs there as the service's
user):

```sh
git clone -u "runuser -u roar-news -- git-upload-pack" bude:/mnt/md3/laion-roar/newsletter/data/internal internal
git -C internal config remote.origin.uploadpack "runuser -u roar-news -- git-upload-pack"
git -C internal config remote.origin.receivepack "runuser -u roar-news -- git-receive-pack"
git -C internal config user.name "<your username on /internal>"
```

Then `git pull`, edit, commit, `git push`. A push updates the files on bude at once
(`receive.denyCurrentBranch = updateInstead`), and the page shows them on the next load. If
someone saved on the page in the meantime, the push is refused: `git pull --rebase`, then push
again.

The page refuses to save over a version it did not show: ticking a task whose line changed, or
saving an edit of an older version, asks to try again.

## Develop and deploy

```sh
cd newsletter/server
bun install
bun run dev      # local, data in ./data, ports 8796 and 8797
bun run check    # TypeScript
bun run deploy   # build for Linux, copy to bude, restart (sh deploy.sh)
```

First-time setup on a new server (as root):

```sh
useradd --system --no-create-home --shell /usr/sbin/nologin roar-news
mkdir -p /mnt/md3/laion-roar/newsletter/bin /mnt/md3/laion-roar/newsletter/data
chown roar-news:roar-news /mnt/md3/laion-roar/newsletter/data
chmod 700 /mnt/md3/laion-roar/newsletter/data
# then from this folder: sh deploy.sh, and on the server: systemctl enable roar-news
```

Back up `data/news.db` (for example with `sqlite3 news.db ".backup news-backup.db"`); it holds
the subscribers, the proof of their consent, the mail settings, the copy of the shared mailbox
with its drafts, and the people with access to
`/internal` (with their passkeys' public keys, notification settings and devices). Back up
`data/push-key.json` with it. The workspace `data/internal/` is a git repository: every clone on
an organizer's computer is a full backup of it.
