// ──────────────────────────────────────────────
// Calendar arithmetic on YYYY-MM-DD dates (and YYYY-MM months), shared by the
// backend and the pages (the browser imports this file too, so: pure).
//
// Every date here is a calendar day read in UTC, so no time zone can move it.
// `isoWeek` is THE week convention: the 200-week line (scrapers/ma200w.js), the
// weekly oscillators (web/src/lib/indicators.js) and the rotation graph
// (web/src/lib/rotation.js) must bucket weeks the same way, so they all read
// it from here.
// ──────────────────────────────────────────────

export const DAY_MS = 86400000;

const utc = date => Date.parse(date + 'T00:00:00Z');

/** The YYYY-MM-DD of a moment in UTC. */
export const isoDate = ms => new Date(ms).toISOString().slice(0, 10);

/** The date `n` calendar days after `date` (before it, for a negative n). */
export const addDays = (date, n) => isoDate(utc(date) + n * DAY_MS);

/** Calendar days from `from` to `to`, negative if `to` comes first. */
export const daysBetween = (from, to) => Math.round((utc(to) - utc(from)) / DAY_MS);

/** True for a real YYYY-MM-DD date: rejects 2026-13-01 and 2026-02-30. */
export function isIsoDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const t = utc(date);
  return !Number.isNaN(t) && isoDate(t) === date;
}

const month = (y, m) => `${y}-${String(m).padStart(2, '0')}`;

/** The month (YYYY-MM) before `ym`. */
export function monthBefore(ym) {
  const [y, m] = ym.split('-').map(Number);
  return m === 1 ? month(y - 1, 12) : month(y, m - 1);
}

/** Every month (YYYY-MM) from `from` to `to` inclusive; both may be full dates. */
export function monthsSpanned(from, to) {
  const months = [];
  let [y, m] = from.slice(0, 7).split('-').map(Number);
  const [yEnd, mEnd] = to.slice(0, 7).split('-').map(Number);
  while (y < yEnd || (y === yEnd && m <= mEnd)) {
    months.push(month(y, m));
    if (++m > 12) { m = 1; y++; }
  }
  return months;
}

/** ISO-8601 week of a date, as 'YYYY-WW' (Monday starts the week; week 1 holds the year's first Thursday). */
export function isoWeek(date) {
  const dt = new Date(utc(date));
  const day = (dt.getUTCDay() + 6) % 7;                 // Monday = 0
  const thursday = new Date(dt);
  thursday.setUTCDate(dt.getUTCDate() - day + 3);       // the week's Thursday names its year
  const y = thursday.getUTCFullYear();
  const w = Math.floor((thursday - Date.UTC(y, 0, 1)) / (7 * DAY_MS)) + 1;
  return `${y}-${String(w).padStart(2, '0')}`;
}

// Indonesia runs one time zone (WIB, UTC+7) with no daylight saving, so a fixed
// offset is all a trading day's boundary needs.
/** Today's date in Jakarta (or `d`'s). */
export function wibDateString(d = new Date()) {
  return isoDate(d.getTime() + 7 * 3600 * 1000);
}
