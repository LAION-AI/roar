# ROAR news

Email sign-up and mailings for LAION ROAR, run by LAION itself. No newsletter service: one small
program with its data in one SQLite file, sending through LAION's own mail server as
`news@laion.ai`.

- **Sign-up with double opt-in.** The website form posts an address; the service emails a
  confirmation link; the address counts only after the person presses "Confirm" on that page.
  Sign-up and confirmation times and IP addresses are stored as proof of consent.
- **Unsubscribe** from a link in every mailing, including one-click unsubscribe in mail apps
  (`List-Unsubscribe` headers, RFC 8058).
- **Admin page** for the mail settings (including the password), a test email, the subscriber
  list (CSV export, unsubscribe, delete) and mailings (draft, preview, test, send, stop).
- **Sending** goes one email at a time at a set rate, so the mail host's limits are not hit.
  A mailing goes to everyone confirmed before it started, and can be stopped and resumed.

## Where it runs

On `bude`, as the systemd service `roar-news` (user `roar-news`):

| What           | Where                                                                       |
| -------------- | --------------------------------------------------------------------------- |
| Program        | `/mnt/md3/laion-roar/newsletter/bin/roar-news` (one file, built with Bun)   |
| Data           | `/mnt/md3/laion-roar/newsletter/data/` (`news.db`, `admin-token`), mode 700 |
| Public part    | `127.0.0.1:8796`: `/subscribe`, `/confirm`, `/unsubscribe`, `/health`       |
| Admin page     | `127.0.0.1:8797`: only through an SSH tunnel, never public                  |
| Logs           | `journalctl -u roar-news`                                                   |
| Service config | `/etc/systemd/system/roar-news.service` (from `roar-news.service` here)     |

Both ports listen on 127.0.0.1 only.

## Open the admin page

```sh
ssh -N -L 8797:127.0.0.1:8797 bude
```

Then open <http://localhost:8797> and log in with the admin token:

```sh
ssh bude cat /mnt/md3/laion-roar/newsletter/data/admin-token
```

The mail password is entered on the admin page and stored only in `news.db` on bude. It is
never shown again; leave the field empty to keep it.

## Mail server

`webtop.vra.ro`, port 587 with STARTTLS, user `news@laion.ai`. From bude, ports 465 and 25 are
blocked, so 587 is the one to use. laion.ai has SPF, DKIM and a strict DMARC policy (`p=reject`),
so mail must go through this server; sent directly from bude it would be rejected.

The mail host may limit how many emails an account sends per hour. Keep "Emails per minute"
below that limit (default 10, which is 600 an hour).

## Going public

The confirmation and unsubscribe links point to the public address set on the admin page
(default `https://news.laion.ai`). Until that address works, do not put the form on the website.

1. DNS for laion.ai: an A and an AAAA record for `news.laion.ai` pointing to bude's public
   addresses (`hostname -I` on bude).
2. Caddy on bude (`/etc/caddy/Caddyfile`), then `systemctl reload caddy`:

   ```
   news.laion.ai {
   	@public path /subscribe /confirm /unsubscribe /health
   	handle @public {
   		reverse_proxy 127.0.0.1:8796
   	}
   	handle {
   		redir https://roar.laion.ai/ 302
   	}
   }
   ```

3. The form on roar.laion.ai is a plain HTML form; it needs no JavaScript:

   ```html
   <form method="post" action="https://news.laion.ai/subscribe">
     <input type="email" name="email" required />
     <input type="hidden" name="source" value="homepage" />
     <!-- Honeypot: hidden with CSS, left empty by people, filled by bots. -->
     <input class="visually-hidden" type="text" name="website" tabindex="-1" autocomplete="off" />
     <button type="submit">Get updates</button>
   </form>
   ```

   With `Accept: application/json` the service answers `{"ok": true}` instead of a page.

## Limits against abuse

- 5 sign-ups per hour from one IP address.
- One confirmation email per address every 10 minutes, and 200 confirmation emails per hour in
  total.
- An address that is already confirmed gets the same answer as a new one, so the form does not
  reveal who is subscribed.
- 10 failed admin logins per 15 minutes.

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
the subscribers, the proof of their consent and the mail settings.
