// ──────────────────────────────────────────────
// Backfill the 200-week line's daily market-wide reading, back to 2014.
// ──────────────────────────────────────────────
// One-time script. Yahoo serves each ticker's full daily history in a SINGLE
// call, so this fetches it once per ticker (~16 years, like the daily
// refresh) and then reads every stock at every trading day from that series:
// no repeated Yahoo calls per ticker per day. History starts where the first
// stocks have 200 weeks behind them (data from ~2010 → readings from ~2014).
//
// Run locally against the PROD table (same pattern as other big
// repopulations — see CLAUDE.md "Testing Locally"):
//   AWS_REGION=ap-southeast-1 TABLE_NAME=ihsg-adl node backend/backfill-ma200w.js
// or, writing nothing to AWS, to a file shaped like GET /api/ma200w (a local
// preview, and a dry run):
//   node backend/backfill-ma200w.js --out /tmp/ma200w.json
//
// It writes only the daily readings (`ma200w#YYYY-MM-DD`), never the snapshot:
// the daily refresh writes that, with weights and names this script lacks.
// The weighted share (pctAboveW) stays null on backfilled days.
//
// ⚠️ Survivorship: the universe is today's listing plus DELISTED_TICKERS
// (2025 only), so the early years miss most companies that have since left —
// the share above the line then leans optimistic. The page says so.
// ──────────────────────────────────────────────

import { writeFileSync } from 'node:fs';
import { getAllTickers } from './lib/tickers.js';
import { fetchChart, fetchQuotes, isStaleComparison } from './scrapers/yahoo.js';
import { weeklyCloses, summarizeMa200w, indexWeekly, ma200wSnapshot, thinWeekly } from './scrapers/ma200w.js';
import { forEachBatch } from './lib/batch.js';
import { isoWeek } from './lib/dates.js';

const DAYS_BACK = 6100;   // as the daily refresh: history to ~2010
const MA_WEEKS = 200;
const FROM = '2014-01-01';
const outArg = process.argv.indexOf('--out');
const OUT = outArg > 0 ? process.argv[outArg + 1] : null;

// One ticker's series, prepared to be read as of any date: its bar dates,
// each bar's week index, and a running sum of the weeks' closes.
function prepare(bars) {
  const weeks = weeklyCloses(bars);
  if (weeks.length < MA_WEEKS) return null;
  const prefix = [0];
  for (const w of weeks) prefix.push(prefix[prefix.length - 1] + w.close);
  const weekOf = new Map(weeks.map((w, i) => [w.week, i]));
  const barWeek = bars.map(b => weekOf.get(isoWeek(b.date)));
  return { bars, barWeek, prefix };
}

// The last bar on or before `date`, by binary search.
function lastBarIndex(bars, date) {
  let lo = 0, hi = bars.length - 1, at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].date <= date) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return at;
}

// Distance from the line as of `date`: the week in progress closes at that
// day's price, the 199 weeks before it at their own closes. Matches
// ma200wSnapshot on the bars up to `date` (checked on the last day below).
function distanceOn(p, date) {
  const i = lastBarIndex(p.bars, date);
  if (i < 0) return null;
  const bar = p.bars[i];
  if (isStaleComparison(bar.date, date)) return null;
  const w = p.barWeek[i];
  if (w == null || w < MA_WEEKS - 1) return null;
  const ma = (p.prefix[w] - p.prefix[w - MA_WEEKS + 1] + bar.adjClose) / MA_WEEKS;
  if (!(ma > 0) || !(bar.adjClose > 0)) return null;
  return (bar.adjClose - ma) / ma * 100;
}

async function backfill() {
  const tickers = await getAllTickers();
  console.log(`Fetching ${DAYS_BACK}d of history for ${tickers.length} tickers...`);
  const prepared = new Map();
  const rawBars = new Map();
  await forEachBatch(tickers, { size: 6, delayMs: 1500 }, async (batch, i) => {
    const results = await Promise.all(batch.map(t => fetchQuotes(t, DAYS_BACK)));
    batch.forEach((t, j) => {
      const p = results[j].length ? prepare(results[j]) : null;
      if (p) { prepared.set(t.replace(/\.JK$/, ''), p); rawBars.set(t.replace(/\.JK$/, ''), results[j]); }
    });
    if ((i / 6) % 20 === 0) console.log(`  fetched ${Math.min(i + 6, tickers.length)}/${tickers.length}`);
  });

  // The trading-day calendar is the IHSG's own: a suspended stock has no bar
  // on a real trading day, and that must not shrink the calendar.
  const indexBars = await fetchChart('^JKSE', DAYS_BACK);
  const dates = indexBars.map(b => b.date).filter(d => d >= FROM);
  console.log(`Reading ${prepared.size} stocks on ${dates.length} trading days from ${dates[0]}...`);

  const trend = [];
  for (const date of dates) {
    const rows = [];
    for (const [ticker, p] of prepared) {
      const pct = distanceOn(p, date);
      if (pct != null) rows.push({ ticker, pctFromMa: Math.round(pct * 10) / 10 });
    }
    if (rows.length) trend.push({ date, ...summarizeMa200w(rows) });
  }

  // The fast path must agree with ma200wSnapshot, the daily refresh's reading.
  const last = dates[dates.length - 1];
  let checked = 0, off = 0;
  for (const [ticker, bars] of rawBars) {
    const snap = ma200wSnapshot(bars.filter(b => b.date <= last), last);
    const fast = distanceOn(prepared.get(ticker), last);
    if (!snap || fast == null) continue;
    checked++;
    if (Math.abs(snap.pctFromMa - Math.round(fast * 10) / 10) > 0.11) off++;
  }
  console.log(`Checked ${checked} stocks on ${last} against ma200wSnapshot: ${off} differ`);
  if (off) throw new Error(`${off} stocks read differently from the daily refresh — not writing`);

  if (OUT) {
    const data = [];
    for (const [ticker, bars] of rawBars) {
      const snap = ma200wSnapshot(bars, last, { trail: true });
      if (snap) data.push({ ticker, ...snap });
    }
    writeFileSync(OUT, JSON.stringify({ success: true, trend: thinWeekly(trend, 260), ihsg: indexWeekly(indexBars), count: data.length, data }));
    console.log(`Wrote ${trend.length} days and ${data.length} stocks to ${OUT}`);
    return;
  }

  const { putMa200wDaily } = await import('./lib/db.js');
  let written = 0;
  for (const row of trend) {
    await putMa200wDaily(row);
    if (++written % 250 === 0) console.log(`  wrote ${written}/${trend.length}`);
  }
  console.log(`Backfill complete: ${written} day(s) written, ${trend[0]?.date} to ${trend[trend.length - 1]?.date}.`);
}

backfill().catch(err => {
  console.error('Backfill failed:', err);
  process.exitCode = 1;
});
