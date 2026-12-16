// ──────────────────────────────────────────────
// Stock Data Scraper (using Yahoo Finance v8 chart API)
// ──────────────────────────────────────────────

import { daysBetween } from '../lib/dates.js';

const YAHOO_BASE = 'https://query1.finance.yahoo.com';

/**
 * Fetch historical chart data for a single ticker via Yahoo Finance v8 API.
 * Returns BOTH raw and dividend/split-adjusted closes. Breadth classification
 * MUST use adjClose: the raw close drops on ex-dividend days (counted as a
 * spurious "decline"), which injects a systematic downward bias that compounds
 * in any cumulative A/D Line. The adjusted series is continuous across ex-div
 * dates. (Verified: BBRI ex-div 2024-03-14 raw −3.91% vs adjusted −0.24%.)
 */
export async function fetchChart(ticker, daysBack = 60, { closes } = {}) {
  const end = Math.floor(Date.now() / 1000);
  const start = end - (daysBack * 86400);
  const url = `${YAHOO_BASE}/v8/finance/chart/${encodeURIComponent(ticker)}?period1=${start}&period2=${end}&interval=1d`;

  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    },
    signal: AbortSignal.timeout(15000), // never let one stalled Yahoo call hang the Lambda
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const data = await res.json();
  return parseChart(data.chart?.result?.[0], { closes });
}

const dayOf = seconds => new Date(seconds * 1000).toISOString().split('T')[0];

/**
 * Daily bars from one v8 chart result, oldest first. A bar with no open or no
 * close is a holiday Yahoo pads in, and is dropped — with two exceptions for
 * a bar that traded (it has an open) but whose close Yahoo left empty:
 *
 * - The LAST bar: Yahoo's newest daily candle can lag its own quote. On
 *   2026-12-08 ^JKSE's bar had open/high/low but close null and volume 0
 *   while meta.regularMarketPrice already held the 5,352.62 close, and the
 *   whole movers/ledger window stopped a session short. When the quote is
 *   from that bar's trading day, it is the close; the bar is marked `filled`.
 * - Any bar whose date is in `closes` ({ date: close }): a close filled on an
 *   earlier run, so a session doesn't vanish again once a newer bar arrives
 *   and the hole is no longer the last bar.
 *
 * Yahoo's own close always wins when it has one. Dates are the bar's UTC day,
 * as ever; the same-day check uses the exchange's offset (IDX: +7h).
 */
export function parseChart(result, { closes } = {}) {
  if (!result) return [];
  const timestamps = result.timestamp || [];
  const quotes = result.indicators?.quote?.[0] || {};
  const adj = result.indicators?.adjclose?.[0]?.adjclose || {};
  const meta = result.meta || {};
  const offset = meta.gmtoffset || 0;
  const last = timestamps.length - 1;

  const out = [];
  for (let i = 0; i < timestamps.length; i++) {
    const open = quotes.open?.[i];
    if (open == null) continue;
    const date = dayOf(timestamps[i]);
    let close = quotes.close?.[i];
    let filled = false;
    if (close == null) {
      if (i === last && meta.regularMarketPrice > 0 && meta.regularMarketTime
        && dayOf(meta.regularMarketTime + offset) === dayOf(timestamps[i] + offset)) {
        close = meta.regularMarketPrice;
        filled = true;
      } else if (closes?.[date] > 0) {
        close = closes[date];
      } else continue;
    }
    out.push({
      date,
      open, close,
      adjClose: adj[i] != null ? adj[i] : close, // fall back to raw if missing
      high: quotes.high?.[i] || 0,
      low: quotes.low?.[i] || 0,
      volume: quotes.volume?.[i] || 0,
      ...(filled ? { filled } : {}),
    });
  }
  return out;
}

/**
 * Fetch all tickers with rate limiting
 */
export async function fetchQuotes(ticker, daysBack = 60) {
  try {
    return await fetchChart(ticker, daysBack);
  } catch (err) {
    console.error(`Failed to fetch ${ticker}:`, err.message?.substring(0, 120));
    return [];
  }
}

// A price move is only meaningful against a RECENT previous close. Two bars far
// apart mean the stock was suspended in between (common on the IDX watchlist
// board, where names halt for months) or — if IDX later reassigned the ticker
// code — that the two bars belong to different companies. Either way the single
// comparison across the gap is noise: a resumed stock often reopens ±70%, and a
// reassigned code compares one company's close to another's. Skip that one
// comparison; the rest of both stretches still count normally.
export const MAX_BAR_GAP_DAYS = 30;

export function isStaleComparison(prevDate, currDate) {
  return daysBetween(prevDate, currDate) > MAX_BAR_GAP_DAYS;
}

/**
 * Fold one ticker's daily bars into the per-day breadth counts, in place:
 * dayMap is { date: { date, advances, declines, unchanged } }. A day it closed
 * above its previous close is an advance, below a decline, equal unchanged.
 *
 * Classified on the ADJUSTED close, so ex-dividend days are not miscounted as
 * declines (the root cause of the old A/D Line's downward drift). A comparison
 * across a gap of more than MAX_BAR_GAP_DAYS is skipped (suspension resume, or
 * a ticker code IDX reassigned to a different company), and the ticker only
 * counts on the days it traded, so a delisted name simply stops counting.
 * Folding ticker by ticker keeps memory bounded over the ~960-ticker scrape.
 */
export function foldTicker(dayMap, quotes) {
  for (let k = 1; k < quotes.length; k++) {
    const prev = quotes[k - 1], curr = quotes[k];
    if (isStaleComparison(prev.date, curr.date)) continue;
    const day = dayMap[curr.date] || (dayMap[curr.date] = { date: curr.date, advances: 0, declines: 0, unchanged: 0 });
    if (curr.adjClose > prev.adjClose) day.advances++;
    else if (curr.adjClose < prev.adjClose) day.declines++;
    else day.unchanged++;
  }
  return dayMap;
}

/**
 * % of stocks above their own 200-day moving average — fold one ticker's bars
 * into the per-day counts (`above200`, `ma200Count`), in place, like foldTicker.
 *
 * The average is a simple mean of the last 200 ADJUSTED closes (ex-dividend
 * drops are not a break below the line). A stock counts on a date only once it
 * has 200 bars behind it, so a new listing joins the count ~10 months after it
 * lists rather than reading as "above" its first few closes. A gap of more than
 * MAX_BAR_GAP_DAYS restarts the window: a suspension (or a reassigned code)
 * splits the history into two stocks as far as the average is concerned, the
 * same rule `isStaleComparison` applies to a single price comparison.
 * "Above" is strict: a stock pinned at the Rp50 floor sits ON its average and
 * is not above it.
 */
export const MA_WINDOW = 200;

export function foldAboveMa(dayMap, quotes, window = MA_WINDOW) {
  let sum = 0, start = 0;
  for (let k = 0; k < quotes.length; k++) {
    if (k > 0 && isStaleComparison(quotes[k - 1].date, quotes[k].date)) { sum = 0; start = k; }
    sum += quotes[k].adjClose;
    if (k - start >= window) sum -= quotes[k - window].adjClose;
    if (k - start + 1 < window) continue;
    const date = quotes[k].date;
    const day = dayMap[date] || (dayMap[date] = { date, advances: 0, declines: 0, unchanged: 0 });
    day.ma200Count = (day.ma200Count || 0) + 1;
    if (quotes[k].adjClose > sum / window) day.above200 = (day.above200 || 0) + 1;
  }
  return dayMap;
}

/**
 * Compute the daily breadth series from raw daily counts.
 *
 * Input: array of { date, advances, declines, unchanged } (any order).
 * Output: array sorted ascending by date, each with spread/ratio/adLine/mcClellan.
 *
 * Non-trading days (advances+declines == 0) are dropped.
 *
 * The cumulative A/D Line (adLine) is a running sum of (advances - declines).
 * NOTE: a raw cumulative A/D Line is NOT a mean-reverting oscillator — it can
 * (and, for the IDX universe, does) trend down for years whenever equal-weight
 * breadth is persistently negative while the cap-weighted index is propped up by
 * a few mega-caps. This is genuine, not a bug: over 2023–2026 ~40 of 44 large
 * caps (and the broad ~500 universe → line ≈ -16k) had more down-days than
 * up-days. So adLine is kept only as a raw datum; the headline breadth measure
 * is pctAdvancing below, which oscillates around 50%.
 *
 * pctAdvancing = advances / (advances + declines) * 100 — the share of the
 * trading universe that rose. It oscillates around a 50% neutral line (>50 =
 * broad strength, <50 = broad weakness) instead of drifting like adLine.
 *
 * McClellan Oscillator = EMA(19) - EMA(39) of the daily spread, seeded with an
 * SMA over the first 19/39 days.
 */
export function computeSeries(dailyCounts) {
  // Drop phantom / non-trading days: a real session with a few hundred liquid
  // stocks cannot have zero advances AND zero declines. These rows come from
  // holidays (Yahoo forward-fills the prior close → all "unchanged") or
  // near-empty scrapes. Keeping them would inject spread=0 and distort the EMAs.
  const days = dailyCounts
    .filter(d => (d.advances + d.declines) > 0)
    .sort((a, b) => a.date.localeCompare(b.date));

  let cumulativeAD = 0;
  const ema19 = { value: 0, alpha: 2 / 20, sum: 0 };
  const ema39 = { value: 0, alpha: 2 / 40, sum: 0 };
  let n = 0;

  return days.map(d => {
    const spread = d.advances - d.declines;
    cumulativeAD += spread;

    const ratio = d.declines === 0
      ? (d.advances === 0 ? 1 : 100)
      : parseFloat((d.advances / d.declines).toFixed(4));

    // % Advancing: share of the advancing+declining universe that rose today.
    // Oscillates around 50% (unchanged excluded so 50 is a true neutral line).
    const advDec = d.advances + d.declines;
    const pctAdvancing = advDec === 0 ? 50 : parseFloat((d.advances / advDec * 100).toFixed(2));

    // McClellan: SMA seed for the first 19 (ema19) / 39 (ema39) days, then EMA.
    n++;
    ema19.sum += spread;
    ema19.value = n < 19
      ? ema19.sum / n                       // partial warmup
      : n === 19
        ? ema19.sum / 19                    // SMA seed
        : spread * ema19.alpha + ema19.value * (1 - ema19.alpha);

    ema39.sum += spread;
    ema39.value = n < 39
      ? ema39.sum / n
      : n === 39
        ? ema39.sum / 39
        : spread * ema39.alpha + ema39.value * (1 - ema39.alpha);

    const mcClellan = parseFloat((ema19.value - ema39.value).toFixed(2));

    // % above the 200-day MA: null before any stock has 200 bars behind it.
    const ma200Count = d.ma200Count || 0;
    const above200 = d.above200 || 0;
    const pctAbove200 = ma200Count ? parseFloat((above200 / ma200Count * 100).toFixed(2)) : null;

    return {
      date: d.date,
      advances: d.advances,
      declines: d.declines,
      unchanged: d.unchanged,
      spread,
      ratio,
      adLine: cumulativeAD,
      mcClellan,
      pctAdvancing,
      above200,
      ma200Count,
      pctAbove200,
    };
  });
}
