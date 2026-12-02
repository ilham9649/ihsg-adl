// Renders the link-preview cards (og:image) for each section into public/og/.
// Run by hand when a section's headline changes, and commit the PNGs:
//   npm run og -- <dir with Fraunces.ttf, Newsreader.ttf, JetBrainsMono.ttf>
// The fonts are the site's own (Google Fonts, OFL), as static TTFs; they are
// not committed. Fetch them with an old user agent, which Google Fonts answers
// with TrueType: curl "https://fonts.googleapis.com/css2?family=Fraunces:wght@600"
// and so on for Newsreader:wght@400 and JetBrains+Mono:wght@500.
//
// Static cards, not today's numbers: a social network caches the image it
// first fetched for a link, so a "live" card would show a stale day anyway.
import { Resvg } from '@resvg/resvg-js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SECTIONS } from '../src/lib/sections.js';

const fontDir = process.argv[2];
if (!fontDir) {
  console.error('usage: npm run og -- <font dir>');
  process.exit(1);
}
const fontFiles = ['Fraunces.ttf', 'Newsreader.ttf', 'JetBrainsMono.ttf'].map(f => join(fontDir, f));

const W = 1200, H = 630, PAD = 80;
const PAPER = '#f7f3ea', INK = '#1a1714', SOFT = '#4a443c', FAINT = '#6f685c', RULE = '#ddd4c3';
const UP = '#2f6b4f', DOWN = '#b0392c';

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// SVG text doesn't wrap; break on words at an approximate width per character.
function wrap(text, maxChars) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && (line + ' ' + word).length > maxChars) { lines.push(line); line = word; }
    else line = line ? line + ' ' + word : word;
  }
  if (line) lines.push(line);
  return lines;
}

function card({ name, headline, dek }) {
  const head = wrap(headline, 21);
  const headSize = head.length > 2 ? 74 : 86;
  const headTop = 250;
  const lastHead = headTop + (head.length - 1) * headSize * 1.08;
  const deks = wrap(dek, 62).slice(0, 2);
  const dekTop = lastHead + 82;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="${PAPER}"/>
  <rect x="0" y="0" width="${W}" height="10" fill="${INK}"/>
  <text x="${PAD}" y="${PAD + 46}" font-family="JetBrains Mono" font-weight="500" font-size="24" letter-spacing="3" fill="${SOFT}">THE JAKARTA LEDGER</text>
  <text x="${W - PAD}" y="${PAD + 46}" text-anchor="end" font-family="JetBrains Mono" font-weight="500" font-size="24" letter-spacing="3" fill="${FAINT}">${esc(name.toUpperCase())}</text>
  <line x1="${PAD}" y1="${PAD + 74}" x2="${W - PAD}" y2="${PAD + 74}" stroke="${RULE}" stroke-width="2"/>
  ${head.map((l, i) => `<text x="${PAD}" y="${headTop + i * headSize * 1.08}" font-family="Fraunces" font-weight="600" font-size="${headSize}" fill="${INK}">${esc(l)}</text>`).join('\n  ')}
  ${deks.map((l, i) => `<text x="${PAD}" y="${dekTop + i * 40}" font-family="Newsreader" font-size="30" fill="${SOFT}">${esc(l)}</text>`).join('\n  ')}
  <line x1="${PAD}" y1="${H - PAD - 34}" x2="${W - PAD}" y2="${H - PAD - 34}" stroke="${RULE}" stroke-width="2"/>
  <rect x="${PAD}" y="${H - PAD - 8}" width="14" height="14" fill="${UP}"/>
  <rect x="${PAD + 20}" y="${H - PAD - 8}" width="14" height="14" fill="${DOWN}"/>
  <text x="${PAD + 50}" y="${H - PAD + 5}" font-family="JetBrains Mono" font-weight="500" font-size="24" fill="${INK}">finance.sulaksono.id</text>
  <text x="${W - PAD}" y="${H - PAD + 5}" text-anchor="end" font-family="JetBrains Mono" font-weight="500" font-size="22" fill="${FAINT}">IDX · IHSG · daily</text>
</svg>`;
}

const out = new URL('../public/og/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });
for (const s of SECTIONS) {
  const png = new Resvg(card(s), {
    font: { fontFiles, loadSystemFonts: false, defaultFontFamily: 'Newsreader' },
  }).render().asPng();
  writeFileSync(join(out, `${s.id}.png`), png);
  console.log(`og/${s.id}.png  ${(png.length / 1024).toFixed(0)} KB`);
}
