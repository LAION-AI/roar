// Mailings written as plain text: the text goes into newsletter/roar-email-template.html,
// whose header, key dates and footer (with the Unsubscribe link) are used as they are.
import templateFile from '../../roar-email-template.html' with { type: 'text' };
import { escapeHtml } from './mail';

const template = templateFile as unknown as string;

export type Composed = {
  label: string;
  headline: string;
  text: string;
  button_text: string;
  button_url: string;
  key_dates: boolean;
  sign_off: string;
};

export const emptyComposed: Composed = {
  label: '',
  headline: '',
  text: '',
  button_text: '',
  button_url: '',
  key_dates: false,
  sign_off: 'Best,\nthe ROAR team at LAION',
};

/** Reads the compose fields from a submitted form. */
export function composedFromForm(form: Record<string, string>): Composed {
  return {
    label: (form.label ?? '').trim(),
    headline: (form.headline ?? '').trim(),
    text: (form.text ?? '').replace(/\r\n?/g, '\n').trim(),
    button_text: (form.button_text ?? '').trim(),
    button_url: (form.button_url ?? '').trim(),
    key_dates: form.key_dates === 'on',
    sign_off: (form.sign_off ?? '').replace(/\r\n?/g, '\n').trim(),
  };
}

/** Checks the fields; returns a message for the admin, or null when they are fine. */
export function composeProblem(c: Composed) {
  if (!c.text) return 'Write some text.';
  if (Boolean(c.button_text) !== Boolean(c.button_url))
    return 'A button needs both its text and its link.';
  if (c.button_url && !safeUrl(c.button_url))
    return 'The button link must start with https:// or mailto:.';
  return null;
}

// ---- Pieces of the template ----

function between(start: string, end?: string) {
  const from = template.indexOf(start);
  const to = end ? template.indexOf(end, from) : template.length;
  if (from === -1 || to === -1) throw new Error(`Email template: marker not found: ${start}`);
  return template.slice(from, to);
}
const head = between('<!doctype html>', '<!-- EDIT: label, headline and intro -->');
const keyDates = between('<!-- EDIT: key dates', '<!-- EDIT: note for agents');
const footer = between('<!-- Footer -->');

const sans = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
const text = `font-family: ${sans}; font-size: 16px; line-height: 25px; color: #061220;`;
const linkStyle = 'color: #10283d; text-decoration: underline';
const row = (padding: string, inner: string) =>
  `<tr>\n<td class="r-pad" style="padding: ${padding}">\n${inner}\n</td>\n</tr>\n`;

const safeUrl = (url: string) => /^(https?:\/\/|mailto:)\S+$/i.test(url);

// **bold**, [text](https://link) and bare https:// links, on already escaped text.
function inline(raw: string) {
  return escapeHtml(raw)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(
      /\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)|(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?])/gi,
      (_, label, url, before, bare) =>
        label
          ? `<a class="r-link" href="${url}" style="${linkStyle}">${label}</a>`
          : `${before}<a class="r-link" href="${bare}" style="${linkStyle}">${bare}</a>`,
    );
}

// Blank lines separate paragraphs. A paragraph whose lines all start with "- " is a list,
// one that starts with "## " is a subheading, and single line breaks are kept.
function body(source: string) {
  const blocks = source
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  return blocks
    .map((block, i) => {
      const gap = i === blocks.length - 1 ? '0' : '16px';
      const lines = block.split('\n');
      if (lines.every((l) => /^[-*•]\s+/.test(l)))
        return `<ul class="r-text" style="margin: 0 0 ${gap} 0; padding: 0 0 0 22px; ${text}">${lines
          .map((l) => `<li style="margin: 0 0 6px 0">${inline(l.replace(/^[-*•]\s+/, ''))}</li>`)
          .join('')}</ul>`;
      if (lines.length === 1 && block.startsWith('## '))
        return `<h2 class="r-text" style="margin: ${i ? '12px' : '0'} 0 10px 0; font-family: ${sans}; font-size: 18px; line-height: 24px; font-weight: 700; color: #061220;">${inline(block.slice(3))}</h2>`;
      return `<p class="r-text" style="margin: 0 0 ${gap} 0; ${text}">${lines.map(inline).join('<br />')}</p>`;
    })
    .join('\n');
}

const plain = (source: string) =>
  source
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|^##\s+|^[-*•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

/** The full email HTML for a mailing written as text. */
export function composeEmail(subject: string, c: Composed) {
  // The grey line inboxes show after the subject: the start of the text, cut at a word.
  const start = plain(c.text);
  const preheader = escapeHtml(
    start.length <= 140 ? start : `${start.slice(0, 140).replace(/\s+\S*$/, '')}…`,
  );
  // Function replacements, so a "$" in the subject or text is kept as it is.
  let html = head
    .replace(/<!--\s*\n\s*LAION ROAR 2027 email template[\s\S]*?-->\n?/, '')
    .replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escapeHtml(subject)}</title>`)
    .replace(
      /(<!-- EDIT: preheader[^>]*-->\s*<div[^>]*>)[\s\S]*?(<\/div>)/,
      (_, open: string, close: string) =>
        `${open}\n${preheader}${'&#8199;&#847;'.repeat(40)}\n${close}`,
    );

  let top = '36px';
  if (c.label) {
    html += row(
      `${top} 40px 0 40px`,
      `<span style="display: inline-block; padding: 4px 11px; border-radius: 999px; background-color: #f5c84c; color: #061220; font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace; font-size: 12px; line-height: 16px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase;">${escapeHtml(c.label)}</span>`,
    );
    top = '16px';
  }
  if (c.headline) {
    html += row(
      `${top} 40px 0 40px`,
      `<h1 class="r-text r-h1" style="margin: 0; font-family: Georgia, 'Times New Roman', serif; font-size: 36px; line-height: 42px; font-weight: 700; color: #061220;">${escapeHtml(c.headline)}</h1>`,
    );
    top = '18px';
  }
  html += row(`${top} 40px 0 40px`, body(c.text));
  if (c.button_text && c.button_url && safeUrl(c.button_url))
    html += row(
      '26px 40px 0 40px',
      `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td class="r-button" bgcolor="#f5c84c" style="border-radius: 999px; background-color: #f5c84c"><a href="${escapeHtml(c.button_url)}" style="display: inline-block; padding: 13px 24px; border-radius: 999px; font-family: ${sans}; font-size: 16px; line-height: 20px; font-weight: 700; color: #061220; text-decoration: none;">${escapeHtml(c.button_text)} &rarr;</a></td></tr></table>`,
    );
  if (c.key_dates) html += keyDates;
  if (c.sign_off)
    html += row(
      '28px 40px 0 40px',
      `<p class="r-text" style="margin: 0; ${text}">${c.sign_off.split('\n').map(inline).join('<br />')}</p>`,
    );
  html += '<tr><td style="height: 36px; line-height: 36px; font-size: 0">&nbsp;</td></tr>\n';
  html += footer;
  return html.replace(/<!-- EDIT:[^>]*-->\n?/g, '');
}
