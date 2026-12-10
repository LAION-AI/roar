// A small, safe Markdown renderer for the internal pages (HISTORY.md and notes in TODO.md).
// Everything is escaped first; only http(s) and mailto links are kept. Covers headings,
// paragraphs, lists (with checkboxes), tables, code blocks, quotes and rules.
import { escapeHtml } from './mail';

const safeUrl = (url: string) => /^(https?:\/\/|mailto:|#|\/)/i.test(url);

export function inline(raw: string) {
  const codes: string[] = [];
  let text = escapeHtml(raw).replace(/`([^`]+)`/g, (_, code: string) => {
    codes.push(`<code>${code}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  text = text
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (all, label: string, url: string) =>
      safeUrl(url.replace(/&amp;/g, '&')) ? `<a href="${url}">${label}</a>` : all,
    )
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2">$2</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_([^_\s][^_]*)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  return text.replace(/\u0000(\d+)\u0000/g, (_, i: string) => codes[Number(i)] ?? '');
}

const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

export function render(source: string, options: { headingOffset?: number } = {}) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  const offset = options.headingOffset ?? 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = /^```(\S*)/.exec(line);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i] ?? '')) code.push(lines[i++] ?? '');
      i++;
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (heading) {
      const level = Math.min(6, (heading[1] ?? '#').length + offset);
      const text = heading[2] ?? '';
      const id = text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      out.push(`<h${level} id="${id}">${inline(text)}</h${level}>`);
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? '')) {
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i] ?? ''))
        rows.push(cells(lines[i++] ?? ''));
      out.push(
        `<div class="scroll"><table><thead><tr>${head.map((h) => `<th>${inline(h)}</th>`).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody></table></div>`,
      );
      continue;
    }
    if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i] ?? ''))
        quote.push((lines[i++] ?? '').replace(/^>\s?/, ''));
      out.push(`<blockquote>${render(quote.join('\n'), options)}</blockquote>`);
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+/;
    if (item.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: string[] = [];
      while (i < lines.length && (item.test(lines[i] ?? '') || /^\s{2,}\S/.test(lines[i] ?? ''))) {
        const current = lines[i] ?? '';
        if (item.test(current)) items.push(current.replace(item, ''));
        else items[items.length - 1] += ` ${current.trim()}`;
        i++;
      }
      const li = items.map((text) => {
        const box = /^\[( |x|X)\]\s+/.exec(text);
        return box
          ? `<li class="check${box[1] === ' ' ? '' : ' done'}"><span aria-hidden="true">${box[1] === ' ' ? '☐' : '☑'}</span> ${inline(text.slice(box[0].length))}</li>`
          : `<li>${inline(text)}</li>`;
      });
      out.push(ordered ? `<ol>${li.join('')}</ol>` : `<ul>${li.join('')}</ul>`);
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() &&
      !/^(#{1,6}\s|```|>|\s*([-*+]|\d+[.)])\s|\s*\|.*\|\s*$)/.test(lines[i] ?? '')
    )
      para.push((lines[i++] ?? '').trim());
    if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`);
    else i++;
  }
  return out.join('\n');
}
