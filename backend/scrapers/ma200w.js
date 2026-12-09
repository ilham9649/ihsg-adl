// ──────────────────────────────────────────────
// 200-Week Moving Average — distance from support, per ticker
// ──────────────────────────────────────────────
// Pure computation only (no fetching) — the daily refresh piggybacks this on
// the per-ticker daily bars it already fetches for breadth (see index.js:
// refreshData), and the backfill script reuses it against a truncated bar
// array to answer "as of" a past date. Either way this module never touches
// the network.
//
// Weekly bucketing uses the SAME ISO-week convention as the frontend's weekly
// Stochastic/Shinohara panels (isoWeek in lib/dates.js, shared with the pages): a week's
// close is whatever the latest available daily close is, including a
// still-forming current week — not just fully "completed" weeks. Matching
// that convention (rather than adding a stricter one here) keeps "200 weeks"
// meaning the same thing everywhere in this codebase.

import { isStaleComparison } from './yahoo.js';
import { isoWeek } from '../lib/dates.js';

const MA_WEEKS = 200;
// How many weekly readings each stock carries: enough for the page to show
// which way it is moving and when it last crossed, small enough that ~800
// stocks fit DynamoDB's 400KB item (26 × ~6 bytes each).
export const TRAIL_WEEKS = 26;

const round1 = v => Math.round(v * 10) / 10;

/**
 * Each week's distance from its own 200-week line, in percent, for every week
 * with 200 behind it: [{ week, date, close, ma, pct }], oldest first. `date`
 * is the week's last bar. A prefix sum keeps it linear however long the
 * history.
 */
export function weeklyDistances(bars) {
  const weeks = weeklyCloses(bars);
  const out = [];
  let sum = 0;
  for (let i = 0; i < weeks.length; i++) {
    sum += weeks[i].close;
    if (i >= MA_WEEKS) sum -= weeks[i - MA_WEEKS].close;
    if (i < MA_WEEKS - 1) continue;
    const ma = sum / MA_WEEKS;
    if (ma > 0) out.push({ week: weeks[i].week, date: weeks[i].date, close: weeks[i].close, ma, pct: (weeks[i].close - ma) / ma * 100 });
  }
  return out;
}

/**
 * Weekly closes from ascending daily bars (fetchChart's output is already
 * sorted this way). Uses the dividend/split-ADJUSTED close, same reason as
 * breadth classification (yahoo.js): a raw close drops on ex-dividend days,
 * which would read as a fake weekly decline right at the average.
 */
export function weeklyCloses(bars) {
  const weeks = [];
  let currentKey = null;
  for (const b of bars) {
    const key = isoWeek(b.date);
    if (key !== currentKey) {
      weeks.push({ week: key, date: b.date, close: b.adjClose });
      currentKey = key;
    } else {
      weeks[weeks.length - 1].close = b.adjClose;
      weeks[weeks.length - 1].date = b.date;
    }
  }
  return weeks;
}

/**
 * One ticker's reading as of the LAST bar in `bars`. Callers control "as of"
 * by how much of the bar array they pass in (see backfill-ma200w.js for a
 * historical read against a truncated array).
 *
 * `asOfDate` is the caller's reference "today" (defaults to the last bar's
 * own date, i.e. no staleness check — the bar IS the reference). Passing the
 * real current date catches a suspended or reassigned ticker whose last bar
 * is old: without this, a stock that hasn't traded in a year reads as
 * sitting motionless AT its line (price == average, a "perfect" test) when
 * it has really just gone silent. Same 30-day gap `isStaleComparison` already
 * uses to reject a stale bar-to-bar comparison for breadth (yahoo.js),
 * applied here to a stale bar-to-today instead.
 *
 * Null when there isn't a full 200 weeks of history yet — a name listed under
 * ~3.8 years ago has no 200-week line to be near, the same honest omission
 * the Valuation page makes for companies its models can't value.
 */
export function ma200wSnapshot(bars, asOfDate, { trail = false } = {}) {
  if (!bars?.length) return null;
  const weeks = weeklyCloses(bars);
  if (weeks.length < MA_WEEKS) return null;

  const last = bars[bars.length - 1];
  if (isStaleComparison(last.date, asOfDate ?? last.date)) return null;

  const trailing = weeks.slice(-MA_WEEKS);
  const ma = trailing.reduce((sum, w) => sum + w.close, 0) / MA_WEEKS;
  const price = last.adjClose;
  if (!(ma > 0) || !(price > 0)) return null;

  // The last TRAIL_WEEKS weekly distances, oldest first, the last one this
  // week's (so it equals pctFromMa): which way the stock is heading, and when
  // it last crossed. Only when `trail` is asked for — the backfill re-slices
  // every stock at every date and needs only today's distance.
  const snap = {
    asOf: last.date,
    price: Math.round(price * 100) / 100,
    ma200w: Math.round(ma * 100) / 100,
    pctFromMa: parseFloat((((price - ma) / ma) * 100).toFixed(1)),
  };
  if (trail) snap.weeks = weeklyDistances(bars).slice(-TRAIL_WEEKS).map(w => round1(w.pct));
  return snap;
}

/**
 * Market-wide reading for one day, from that day's per-ticker snapshots.
 * `pctNear` (within `band`% either side of the line) is the headline number —
 * a support-testing analogue of pctAdvancing: it tells you how much of the
 * market is sitting AT its long-term trend right now, not which side of it.
 */
export function summarizeMa200w(rows, band = 5, weights = null) {
  const universeCount = rows.length;
  if (universeCount === 0) return { universeCount: 0, pctNear: 0, pctBelow: 0, pctAboveW: null };
  const near = rows.filter(r => Math.abs(r.pctFromMa) <= band).length;
  const below = rows.filter(r => r.pctFromMa < 0).length;
  // The same split by index weight: how much of the IHSG sits above its own
  // line, among the members that have one. Null without weights (the backfill).
  let pctAboveW = null;
  if (weights) {
    let total = 0, above = 0;
    for (const r of rows) {
      const w = weights[r.ticker];
      if (!(w > 0)) continue;
      total += w;
      if (r.pctFromMa >= 0) above += w;
    }
    if (total > 0) pctAboveW = parseFloat((above / total * 100).toFixed(2));
  }
  return {
    universeCount,
    pctNear: parseFloat((near / universeCount * 100).toFixed(2)),
    pctBelow: parseFloat((below / universeCount * 100).toFixed(2)),
    pctAboveW,
  };
}

/**
 * The IHSG against its own 200-week line, week by week, from its daily bars:
 * [[date, close, line, pct]], oldest first, rounded for the wire. The index
 * has no dividends, so its close is its adjusted close.
 */
export function indexWeekly(indexBars) {
  const bars = indexBars.map(b => ({ date: b.date, adjClose: b.close }));
  return weeklyDistances(bars).map(w => [w.date, Math.round(w.close * 100) / 100, Math.round(w.ma * 100) / 100, round1(w.pct)]);
}

/**
 * Thin a daily series to one reading a week (each ISO week's last session),
 * keeping the most recent `keepDaily` days whole. The page charts the long
 * history weekly; a 200-week line moves too slowly for daily points to add
 * anything but bytes.
 */
export function thinWeekly(rows, keepDaily = 0) {
  const cut = rows.length - keepDaily;
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    if (i >= cut) { out.push(rows[i]); continue; }
    const next = rows[i + 1];
    if (!next || isoWeek(next.date) !== isoWeek(rows[i].date)) out.push(rows[i]);
  }
  return out;
}
