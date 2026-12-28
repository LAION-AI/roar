// Sending through LAION's mail server, and the emails the service writes itself.
import nodemailer from 'nodemailer';
import type { Settings } from './db';

export type Message = {
  to: string;
  subject: string;
  html: string;
  text?: string;
  headers?: Record<string, string>;
};

const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z0-9-]{2,}$/i;
// Domains reserved for examples and tests (RFC 2606, RFC 6761): no mail can ever arrive there.
const RESERVED =
  /@(?:[^@]+\.)?(?:example\.(?:com|net|org)|[^@]+\.(?:example|invalid|localhost|test))$/i;
/** The address, trimmed, if mail can be sent there; otherwise null. */
export function normalizeEmail(raw: string) {
  const email = raw.trim();
  return email.length <= 254 && EMAIL.test(email) && !RESERVED.test(email) ? email : null;
}

export const smtpError = (error: unknown) => {
  const e = error as { message?: string; response?: string; code?: string };
  return [e.code, e.response ?? e.message].filter(Boolean).join(': ') || String(error);
};

export function createTransport(s: Settings) {
  return nodemailer.createTransport({
    host: s.smtp_host,
    port: Number(s.smtp_port),
    secure: s.smtp_security === 'tls',
    requireTLS: s.smtp_security === 'starttls',
    ignoreTLS: s.smtp_security === 'none',
    auth: s.smtp_user ? { user: s.smtp_user, pass: s.smtp_pass } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

export async function send(s: Settings, message: Message) {
  const transport = createTransport(s);
  try {
    return await transport.sendMail({
      from: { name: s.from_name, address: s.from_email },
      replyTo: s.reply_to || undefined,
      to: message.to,
      subject: message.subject,
      html: message.html,
      text: message.text ?? htmlToText(message.html),
      headers: message.headers,
    });
  } finally {
    transport.close();
  }
}

/** A readable plain-text version of an HTML email. */
export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|title)[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<div[^>]*display:\s*none[\s\S]*?<\/div\s*>/gi, '')
    .replace(/\s+/g, ' ')
    .replace(
      /<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a\s*>/gi,
      (_, url: string, label: string) => {
        const text = label.replace(/<[^>]+>/g, '').trim();
        if (!text) return '';
        return url.startsWith('mailto:') || text === url ? text : `${text} (${url})`;
      },
    )
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h[1-6]|tr|li|div)\s*>/gi, '\n\n')
    .replace(/<\/td\s*>/gi, '  ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&rarr;/g, '→')
    .replace(/&middot;/g, '·')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/[‌ ͏]/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// ---- The service's own emails (same look as newsletter/roar-email-template.html) ----

const sans = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

function shell(title: string, body: string, siteUrl: string) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light dark; supported-color-schemes: light dark; }
@media (prefers-color-scheme: dark) {
  .r-body { background-color: #02070d !important; }
  .r-card { background-color: #061220 !important; }
  .r-text { color: #eef3f7 !important; }
  .r-muted { color: #9db0c0 !important; }
  .r-link { color: #f5c84c !important; }
  .r-line { border-color: #1d374e !important; }
}
[data-ogsb] .r-body { background-color: #02070d !important; }
[data-ogsb] .r-card { background-color: #061220 !important; }
[data-ogsc] .r-text { color: #eef3f7 !important; }
[data-ogsc] .r-muted { color: #9db0c0 !important; }
[data-ogsc] .r-link { color: #f5c84c !important; }
</style>
</head>
<body class="r-body" style="margin:0;padding:0;background-color:#e8edf0;">
<table role="presentation" class="r-body" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#e8edf0" style="background-color:#e8edf0;">
<tr><td align="center" style="padding:32px 12px;">
<table role="presentation" class="r-card" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="max-width:560px;background-color:#ffffff;border-radius:18px;">
<tr><td style="padding:32px 36px 0 36px;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    <td style="padding-right:12px;vertical-align:middle;"><img src="${siteUrl}/apple-touch-icon.png" width="40" height="40" alt="LAION ROAR" style="display:block;width:40px;height:40px;border-radius:9px;"></td>
    <td class="r-text" style="vertical-align:middle;font-family:${sans};font-size:15px;line-height:20px;font-weight:700;letter-spacing:0.04em;color:#061220;">LAION ROAR 2027</td>
  </tr></table>
</td></tr>
${body}
<tr><td style="padding:0 36px 30px 36px;">
  <div class="r-line r-muted" style="padding-top:18px;border-top:1px solid #dde4ea;font-family:${sans};font-size:12px;line-height:19px;color:#536778;">
    LAION e.V. · <a class="r-link" href="mailto:roar@laion.ai" style="color:#10283d;">roar@laion.ai</a> · <a class="r-link" href="https://laion.ai/impressum" style="color:#10283d;">Impressum</a> · <a class="r-link" href="https://laion.ai/privacy-policy" style="color:#10283d;">Privacy</a>
  </div>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

const heading = (text: string) =>
  `<tr><td style="padding:30px 36px 0 36px;"><h1 class="r-text" style="margin:0;font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:34px;font-weight:700;color:#061220;">${text}</h1></td></tr>`;

const paragraph = (html: string, muted = false) =>
  `<tr><td style="padding:16px 36px 0 36px;"><p class="${muted ? 'r-muted' : 'r-text'}" style="margin:0;font-family:${sans};font-size:${muted ? 14 : 16}px;line-height:${muted ? 21 : 25}px;color:${muted ? '#536778' : '#061220'};">${html}</p></td></tr>`;

const button = (label: string, url: string) =>
  `<tr><td style="padding:24px 36px 0 36px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#f5c84c" style="border-radius:999px;background-color:#f5c84c;"><a href="${url}" style="display:inline-block;padding:13px 24px;border-radius:999px;font-family:${sans};font-size:16px;line-height:20px;font-weight:700;color:#061220;text-decoration:none;">${label}</a></td></tr></table></td></tr>`;

const spacer = `<tr><td style="padding:0 0 30px 0;"></td></tr>`;

/**
 * Adds a one-line unsubscribe footer to a mailing whose HTML has no {{UNSUBSCRIBE_URL}} link of
 * its own: just before </body>, or at the end of an HTML fragment.
 */
export function addUnsubscribeFooter(html: string, url: string) {
  const footer = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" class="r-muted" style="padding:8px 12px 32px 12px;font-family:${sans};font-size:12px;line-height:19px;color:#536778;">
You get this email because you signed up for ROAR news at roar.laion.ai. · <a class="r-link" href="${escapeHtml(url)}" style="color:#10283d;text-decoration:underline;">Unsubscribe</a>
</td></tr></table>`;
  const at = html.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i);
  return at === -1 ? `${html}\n${footer}` : `${html.slice(0, at)}${footer}\n${html.slice(at)}`;
}

export function confirmationEmail(s: Settings, token: string): Omit<Message, 'to'> {
  const url = `${s.public_url}/confirm?t=${encodeURIComponent(token)}`;
  const html = shell(
    'Confirm your subscription',
    heading('Please confirm your email address') +
      paragraph(
        'Someone, hopefully you, asked to get news about LAION ROAR 2027 at this address: deadlines, the review and the conference. Confirm and you are on the list. You can unsubscribe at any time.',
      ) +
      button('Confirm subscription', url) +
      paragraph(
        'If you did not ask for this, ignore this email and you will not hear from us again.',
        true,
      ) +
      spacer,
    s.site_url,
  );
  return {
    subject: 'Confirm your subscription to ROAR news',
    html,
    text: `Please confirm your email address

Someone, hopefully you, asked to get news about LAION ROAR 2027 at this address: deadlines, the review and the conference. Confirm and you are on the list. You can unsubscribe at any time.

Confirm subscription: ${url}

If you did not ask for this, ignore this email and you will not hear from us again.

LAION e.V. · roar@laion.ai · https://laion.ai/impressum`,
  };
}

export function testEmail(s: Settings): Omit<Message, 'to'> {
  const when = new Date().toUTCString();
  return {
    subject: 'ROAR news: test email',
    html: shell(
      'Test email',
      heading('The mail settings work.') +
        paragraph(
          `This test was sent by the ROAR news service through ${escapeHtml(s.smtp_host)} as ${escapeHtml(s.smtp_user)}, at ${when}.`,
        ) +
        spacer,
      s.site_url,
    ),
  };
}
