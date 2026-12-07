// Builds the images at the top of README.md, so GitHub serves them from the repo itself:
//
//   public/brand/roar-banner.svg   the dark lockup on its own dark background. It reads on
//                                  GitHub's light and dark themes alike, whatever the system
//                                  setting (a <picture> with prefers-color-scheme follows the
//                                  system, so a dark system on GitHub's light theme got the
//                                  pale logo on white).
//   public/badges/*.svg            the static badges, saved from shields.io. Linked straight
//                                  from shields.io they go through GitHub's image proxy, which
//                                  gives up (504) when shields.io is slow, and show as broken.
//   public/badges/badges.json      which shields.io URL each badge was saved from.
//
// Run after changing the dates or the links in src/data/conference.ts, then commit the files:
//
//   bun run readme
//
// Needs network access to img.shields.io. The GitHub stars badge stays live on shields.io
// (a count can't be a static file); the two workflow badges come from GitHub.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { conference } from '../src/data/conference';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const NIGHT = '061220'; // --night in src/styles/global.css
const INK = '10283d'; // --ink
const GOLD = 'f5c84c';

// ---- Banner -------------------------------------------------------------------------------
const lockup = readFileSync(join(ROOT, 'public/brand/roar-lockup-dark.svg'), 'utf8');
const inner = lockup
  .replace(/^<svg[^>]*>/, '')
  .replace(/<\/svg>\s*$/, '')
  .replace(/<title>.*?<\/title>/, '');
const [W, H, PX, PY] = [479, 120, 44, 30]; // lockup viewBox, padding
const banner =
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W + 2 * PX} ${H + 2 * PY}" ` +
  `role="img" aria-label="LAION ROAR 2027"><title>LAION ROAR 2027</title>` +
  `<rect width="${W + 2 * PX}" height="${H + 2 * PY}" rx="18" fill="#${NIGHT}"/>` +
  `<g transform="translate(${PX} ${PY})">${inner}</g></svg>\n`;
writeFileSync(join(ROOT, 'public/brand/roar-banner.svg'), banner);
console.log('Wrote public/brand/roar-banner.svg');

// ---- Badges -------------------------------------------------------------------------------
// shields.io static badge path: dashes and underscores doubled, spaces as underscores.
const part = (s: string) =>
  encodeURIComponent(s.replace(/_/g, '__').replace(/-/g, '--').replace(/ /g, '_'));
const badge = (label: string, message: string, color: string, extra = '') =>
  `https://img.shields.io/badge/${part(label)}-${part(message)}-${color}?labelColor=${NIGHT}${extra}`;

const badges: Record<string, string> = {
  'website.svg': badge('website', 'roar.laion.ai', INK),
  'paper-deadline.svg': badge('paper deadline', `${conference.deadline} (TBA)`, GOLD),
  'conference.svg': badge(
    'conference',
    `${conference.dates} · ${conference.format.toLowerCase()}`,
    GOLD,
  ),
  'license.svg': badge('license', 'MIT', INK),
  'discord.svg': badge('Discord', 'LAION', '5865F2', '&logo=discord&logoColor=white'),
};

async function get(url: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      const body = await res.text();
      if (!res.ok || !body.startsWith('<svg')) throw new Error(`HTTP ${res.status}`);
      return body.endsWith('\n') ? body : `${body}\n`;
    } catch (err) {
      if (attempt === 3) throw new Error(`${url}: ${err}`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

const dir = join(ROOT, 'public/badges');
mkdirSync(dir, { recursive: true });
for (const [file, url] of Object.entries(badges)) {
  writeFileSync(join(dir, file), await get(url));
  console.log(`Wrote public/badges/${file}`);
}
writeFileSync(join(dir, 'badges.json'), `${JSON.stringify(badges, null, 2)}\n`);
console.log('Wrote public/badges/badges.json');
