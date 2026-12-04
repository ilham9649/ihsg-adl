// Fails the build if any page carries an inline <script> (or an inline event
// handler). The CSP is `script-src 'self'`, so the browser would block it in
// production — a button that silently does nothing — while `npm run dev`,
// which serves scripts as files, works fine.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dist = new URL('../dist/', import.meta.url).pathname;
const pages = readdirSync(dist, { recursive: true }).filter(f => f.endsWith('.html'));
const bad = [];
for (const f of pages) {
  const html = readFileSync(join(dist, f), 'utf8');
  for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
    if (!/\bsrc=/i.test(tag) && !/type="application\/(ld\+)?json"/i.test(tag)) bad.push(`${f}: inline ${tag}`);
  }
  for (const [attr] of html.matchAll(/\son[a-z]+="[^"]*"/gi)) bad.push(`${f}: inline handler${attr}`);
}
if (bad.length) {
  console.error(`CSP check: ${bad.length} inline script(s) the browser would block:\n  ${bad.join('\n  ')}`);
  process.exit(1);
}
console.log(`CSP check: ${pages.length} pages, no inline scripts`);
