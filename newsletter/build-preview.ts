// Renders newsletter/preview-light-dark.png: the email template side by side, in light mode and
// in the dark mode that Apple Mail, Outlook for Mac and others show. Run it after changing
// roar-email-template.html:
//
//   bun newsletter/build-preview.ts      (set CHROME_PATH if Chrome is not found)
//
// Each half is an iframe whose `color-scheme` sets the template's prefers-color-scheme.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const TEMPLATE = pathToFileURL(join(HERE, 'roar-email-template.html')).href;
const OUT = join(HERE, 'preview-light-dark.png');
const TMP = join(HERE, '../node_modules/.cache/roar-email-preview');
const WIDTH = 700; // per half
const HEIGHT = Number(process.env.PREVIEW_HEIGHT ?? 1248);

const chrome = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
]
  .filter(Boolean)
  .find((c) => (c!.includes('/') ? existsSync(c!) : spawnSync('which', [c!]).status === 0));
if (!chrome) throw new Error('Chrome not found. Set CHROME_PATH.');

const frame = (scheme: 'light' | 'dark') =>
  `<iframe src="${TEMPLATE}" style="color-scheme: ${scheme}" title="${scheme}"></iframe>`;
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html, body { margin: 0; } body { display: flex; }
iframe { display: block; border: 0; width: ${WIDTH}px; height: ${HEIGHT}px; }
</style></head><body>${frame('light')}${frame('dark')}</body></html>`;

mkdirSync(TMP, { recursive: true });
const page = join(TMP, 'preview.html');
writeFileSync(page, html);
const r = spawnSync(
  chrome,
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--allow-file-access-from-files',
    '--virtual-time-budget=6000',
    `--window-size=${WIDTH * 2},${HEIGHT}`,
    '--force-device-scale-factor=1',
    `--screenshot=${OUT}`,
    pathToFileURL(page).href,
  ],
  { encoding: 'utf8' },
);
if (r.status !== 0) throw new Error(`Chrome failed: ${r.stderr}`);
console.log(`Wrote ${OUT}`);
