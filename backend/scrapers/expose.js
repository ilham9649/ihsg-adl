// ──────────────────────────────────────────────
// Public expose archive — the filings in the research bucket, as one list
// ──────────────────────────────────────────────
// The PDFs live in s3://sulaksono-idx-data/idx-public-expose/decks/<CODE>/,
// one file per attachment of an IDX announcement, named by the download that
// put them there:
//
//   <d>_<mon>_<yy>_<kind>_<part>_f_<id>_<n>_<CODE>_<the IDX's own file name>.pdf
//   24_jan_25_materi_2_f_31847784_0_ZBRA_Public_Expose_31847784_lamp2_pdf.pdf
//
// date = the day the IDX posted the announcement (not the day of the event);
// kind = materi (the presentation), hasil (the company's report of what was
// said) or other; id = the IDX announcement, which every attachment of one
// filing shares; part = which attachment. The page shows one row per filing.
//
// A name that doesn't fit is counted and left out, never guessed: one stray
// copy (BBRI, an attachment saved a second time without its date) is the only
// one today.
//
// Pure: listing the bucket is lib/bucket.js's job.

import { isIsoDate } from '../lib/dates.js';

export const EXPOSE_PREFIX = 'idx-public-expose/decks/';

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const KEY = /^([A-Z0-9]{2,6})\/((\d{1,2})_([a-z]{3})_(\d{2})_(materi|hasil|other)_(\d+)_f_(\d+)_\d+_([A-Z0-9]{2,6})_[^/]+\.pdf)$/;

/** One object key → { code, file, date, kind, part, id }, or null if it isn't a dated filing. */
export function parseExposeKey(key) {
  if (typeof key !== 'string' || !key.startsWith(EXPOSE_PREFIX)) return null;
  const m = key.slice(EXPOSE_PREFIX.length).match(KEY);
  if (!m) return null;
  const [, code, file, d, mon, yy, kind, part, id, named] = m;
  if (named !== code || !MONTHS[mon]) return null; // filed under one company, named for another: don't guess
  const date = `20${yy}-${String(MONTHS[mon]).padStart(2, '0')}-${d.padStart(2, '0')}`;
  if (!isIsoDate(date)) return null;
  return { code, file, date, kind, part: Number(part), id };
}

/**
 * The bucket's objects ([{ key, size, modified }]) → the archive:
 *   data: [[code, date, kind, id, [[part, bytes, file], …]], …] — one row per
 *         filing, newest first, its attachments in order;
 *   files, bytes, companies: what the rows hold; skipped: keys left out;
 *   updatedAt: when the newest object landed (ISO), so the page can say how
 *         current the archive is.
 * A filing whose attachments disagree on company, date or kind keeps the
 * first one's and adds the rest as parts: they share the IDX's id, so they
 * are one announcement whatever their names say.
 */
export function buildExposeIndex(objects) {
  const filings = new Map();
  let files = 0, bytes = 0, skipped = 0, updatedAt = null;
  for (const o of objects) {
    const f = parseExposeKey(o.key);
    if (!f) { skipped++; continue; }
    files++;
    bytes += o.size || 0;
    if (o.modified && (!updatedAt || o.modified > updatedAt)) updatedAt = o.modified;
    if (!filings.has(f.id)) filings.set(f.id, [f.code, f.date, f.kind, f.id, []]);
    filings.get(f.id)[4].push([f.part, o.size || 0, f.file]);
  }
  const data = [...filings.values()];
  for (const row of data) row[4].sort((a, b) => a[0] - b[0] || (a[2] < b[2] ? -1 : 1));
  data.sort((a, b) => (a[1] !== b[1] ? (a[1] < b[1] ? 1 : -1) : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[3] < b[3] ? -1 : 1));
  const companies = new Set(data.map(r => r[0])).size;
  return { updatedAt, filings: data.length, files, bytes, companies, skipped, data };
}
