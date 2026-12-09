// Numbers and dates as every page prints them, built on the browser's Intl so
// there is one set of rules: a true minus sign (−) for negatives, en-US digit
// grouping, dates in the en-GB order ("12 Nov 2026"), a dash for no value.
// Pure: no DOM, so it runs (and is tested) in Node too.

export const MINUS = '−';
export const NONE = '—';

const missing = v => v == null || !Number.isFinite(v);

/** 1,234 — rounded to a whole number, with grouping. */
export const whole = v => (missing(v) ? NONE : Math.round(v).toLocaleString('en-US'));

/** 1,234.56 — fixed decimals, with grouping. */
export const fixed = (v, dp = 2) => (missing(v) ? NONE
  : v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp }));

/** +1.2 / −0.4, with an optional unit: signed(3.14, 1, ' pts') → '+3.1 pts'. */
export const signed = (v, dp = 1, unit = '') => (missing(v) ? NONE
  : (v >= 0 ? '+' : MINUS) + Math.abs(v).toFixed(dp) + unit);

/** +1.2% from a value already in percent. */
export const pct = (v, dp = 1) => signed(v, dp, '%');

/** +1.2% from a fraction (0.012). */
export const pctOf = (v, dp = 1) => (missing(v) ? NONE : signed(v * 100, dp, '%'));

const compactFormats = new Map();
/**
 * Short for big numbers: 1.2T, 340B, 56M, 1.2K. `digits` is the most decimals
 * kept; `sign` puts a + on positives (a flow, where the direction is the point).
 */
export function compact(v, { digits = 1, sign = false } = {}) {
  if (missing(v)) return NONE;
  const key = `${digits}${sign}`;
  let format = compactFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat('en-US', {
      notation: 'compact', maximumFractionDigits: digits, signDisplay: sign ? 'exceptZero' : 'auto',
    });
    compactFormats.set(key, format);
  }
  return format.format(v).replace('-', MINUS);
}

/** A multiple: 9.4×, 1.14× (dp places), and whole past a hundred: 160×. */
export const times = (v, dp = 1) => (missing(v) ? NONE
  : (v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(dp)) + '×');

/** Rupiah, short and signed: +Rp 1.2T, −Rp 340B. */
export const rupiahFlow = v => (missing(v) ? NONE : (v >= 0 ? '+' : MINUS) + 'Rp ' + compact(Math.abs(v)));

const ordinals = new Intl.PluralRules('en-US', { type: 'ordinal' });
const SUFFIX = { one: 'st', two: 'nd', few: 'rd', other: 'th' };
/** 1st, 2nd, 3rd, 11th, 22nd. */
export const ordinal = n => `${n}${SUFFIX[ordinals.select(n)]}`;

// ── Dates ── Every date the API sends is a calendar day, YYYY-MM-DD, read in UTC
// so no time zone can move it to the day before.
const dateFormats = new Map();
function dateFormat(opts) {
  const key = JSON.stringify(opts);
  let format = dateFormats.get(key);
  if (!format) dateFormats.set(key, format = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...opts }));
  return format;
}
const asDate = ds => new Date(ds + 'T00:00:00Z');

/** 12 Nov 2026; opts extend or override Intl's (e.g. { weekday: 'short' }). */
export const dateText = (ds, opts = {}) => (ds
  ? dateFormat({ day: 'numeric', month: 'short', year: 'numeric', ...opts }).format(asDate(ds)) : NONE);

/** Thu, 12 November 2026 — a session named in a headline. */
export const dayText = ds => dateText(ds, { weekday: 'short', month: 'long' });

/** 1 Oct – 28 Oct 2026: the year once when both ends share it. */
export function spanText(from, to) {
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  const start = dateText(from, sameYear ? { year: undefined } : {});
  return `${start} – ${dateText(to)}`;
}

// "Perusahaan Perseroan (Persero) PT Telekomunikasi Indonesia Tbk" →
// "Telekomunikasi Indonesia": the legal form is on every name and pushes the
// figures off screen.
export const shortName = n => (n || NONE).replace(/^Perusahaan Perseroan \(Persero\)\s+/i, '')
  .replace(/^PT\.?\s+/i, '').replace(/,?\s+Tbk\.?$/i, '');
