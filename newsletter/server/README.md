# ROAR news

Email sign-up and mailings for LAION ROAR, run by LAION itself. No newsletter service: one small
program with its data in one SQLite file, sending through LAION's own mail server as
`news@laion.ai`.

- **Sign-up with double opt-in.** The website form posts an address; the service emails a
  confirmation link; the address counts only after the person presses "Confirm" on that page.
  Sign-up and confirmation times and IP addresses are stored as proof of consent. The form gets
  its "Check your inbox" page at once; the confirmation email goes out in the background, with
  two more tries (after 1 and 10 minutes) if the mail server fails. Failures are in the log.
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
   around the proxy by using bude's address), passes `/subscribe`, `/confirm`, `/unsubscribe`
   and `/health` to the service, and sends everything else to roar.laion.ai. Cloudflare passes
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
