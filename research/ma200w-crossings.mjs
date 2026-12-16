// ──────────────────────────────────────────────
// Does crossing the 200-week line mean anything on the IDX? An event study.
// ──────────────────────────────────────────────
// Usage:
//   node research/ma200w-crossings.mjs [--refresh-prices]
// Writes research/ma200w-crossings-results.md. Prices: Yahoo, ~16 years per
// ticker (today's listing plus the 2025 delistings), cached in
// research/data/daily.json (not committed; ~8 minutes to fetch).
//
// The Trend Line page lists who crossed their own 200-week line in the last
// four weeks. This asks whether that list is worth a reader's attention: what
// a stock did after its weekly close crossed its line, against the market.
//
// Rules, fixed before the first run — do not tune them to the result:
//   - The line and a crossing are exactly the page's (scrapers/ma200w.js):
//     200 weekly adjusted closes; a crossing is a weekly close on the other
//     side of the line from the week before. Two variants:
//       every   — any crossing;
//       clean   — one after ≥ 13 weeks (a quarter) on the other side, so a
//                 stock whipsawing round its line counts once, not each week.
//   - The signal is known at the week's last close; the position is entered at
//     the close of the next session and held 20, 65 or 130 sessions (about 4,
//     13 and 26 weeks). No same-day look-ahead.
//   - Benchmark: the equal-weight average return of every eligible stock over
//     the same sessions. Excess = the stock's return − the benchmark − 0.4%
//     round-trip costs (IDX fee, levy, 0.1% sales tax).
//   - Eligible (the event stock and the benchmark alike): on the signal date,
//     median traded value over its last 20 sessions ≥ Rp 1bn and close ≥ Rp 50,
//     the rule of research/lpm-backtest.mjs. A price must exist at entry and
//     exit (a halted stock's last close counts for ≤ 5 sessions, then it drops).
//   - Statistics: mean and median excess, hit rate (excess > 0), and t over
//     entry months (each month's mean excess is one observation), so a month
//     with forty crossings counts once. 13- and 26-week holds overlap across
//     months, which flatters t: read t under 3 as weak.
//   - Periods by signal date: 2014–18, 2019–22, 2023–26. An effect worth stating
//     shows in all three.
//   - The IHSG's own crossings are listed, not tested: there are too few.
//
// Known bias, stated rather than hidden: the universe is today's listing plus
// the 2025 delistings, so most companies that left before 2025 (often after
// falling through their lines) are missing. That flatters a stock that crossed
// DOWN (the worst outcomes left the sample) more than one that crossed up.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { getAllTickers } from '../backend/lib/tickers.js';
import { fetchChart, fetchQuotes } from '../backend/scrapers/yahoo.js';
import { weeklyDistances, indexWeekly } from '../backend/scrapers/ma200w.js';
import { forEachBatch } from '../backend/lib/batch.js';
import { mean, sd, median } from '../backend/lib/stats.js';

const DAYS_BACK = 6100;
const HORIZONS = [20, 65, 130];
const COST = 0.004;
const MIN_VALUE = 1e9, MIN_PRICE = 50, VALUE_WINDOW = 20, STALE = 5;
const CLEAN_WEEKS = 13;
const PERIODS = [['2014-01-01', '2018-12-31', '2014–18'], ['2019-01-01', '2022-12-31', '2019–22'], ['2023-01-01', '2026-12-31', '2023–26']];

const DATA_DIR = new URL('./data/', import.meta.url);
mkdirSync(DATA_DIR, { recursive: true });
const cacheFile = new URL('daily.json', DATA_DIR);

// ── data ──────────────────────────────────────
async function loadPrices() {
  if (existsSync(cacheFile) && !process.argv.includes('--refresh-prices')) return JSON.parse(readFileSync(cacheFile, 'utf8'));
  const tickers = await getAllTickers();
  console.log(`Fetching ${DAYS_BACK}d for ${tickers.length} tickers...`);
  const out = { index: null, stocks: {} };
  await forEachBatch(tickers, { size: 6, delayMs: 1500 }, async (batch, i) => {
    const results = await Promise.all(batch.map(t => fetchQuotes(t, DAYS_BACK)));
    batch.forEach((t, j) => {
      const bars = results[j];
      if (bars.length) out.stocks[t.replace(/\.JK$/, '')] = bars.map(b => [b.date, b.adjClose, b.close, b.volume]);
    });
    if ((i / 6) % 25 === 0) console.log(`  ${Math.min(i + 6, tickers.length)}/${tickers.length}`);
  });
  out.index = (await fetchChart('^JKSE', DAYS_BACK)).map(b => [b.date, b.close]);
  writeFileSync(cacheFile, JSON.stringify(out));
  return out;
}

const data = await loadPrices();
const calendar = data.index.map(([d]) => d);           // the market's sessions
const at = new Map(calendar.map((d, i) => [d, i]));
const N = calendar.length;

// Each stock on the market's calendar: its adjusted close (carried ≤ STALE
// sessions over a halt, then null) and whether it was eligible that session.
const stocks = {};
for (const [code, rows] of Object.entries(data.stocks)) {
  const px = new Array(N).fill(null), ok = new Array(N).fill(false);
  let last = null, lastAt = -Infinity, r = 0;
  const values = [];
  for (let i = 0; i < N; i++) {
    while (r < rows.length && rows[r][0] <= calendar[i]) {
      const [, adj, close, vol] = rows[r];
      last = { adj, close };
      lastAt = i;
      values.push(close * vol);
      if (values.length > VALUE_WINDOW) values.shift();
      r++;
    }
    if (last && i - lastAt <= STALE) {
      px[i] = last.adj;
      ok[i] = i === lastAt && last.close >= MIN_PRICE && values.length === VALUE_WINDOW && median(values) >= MIN_VALUE;
    }
  }
  stocks[code] = { rows, px, ok };
}

// The benchmark: equal-weight return of every eligible stock, entry → exit.
const benchCache = new Map();
function benchmark(signal, entry, h) {
  const key = `${signal}|${entry}|${h}`;
  if (benchCache.has(key)) return benchCache.get(key);
  const rets = [];
  for (const s of Object.values(stocks)) {
    if (!s.ok[signal] || s.px[entry] == null || s.px[entry + h] == null) continue;
    rets.push(s.px[entry + h] / s.px[entry] - 1);
  }
  const v = rets.length >= 30 ? mean(rets) : null;
  benchCache.set(key, v);
  return v;
}

// ── events ────────────────────────────────────
const events = [];   // { code, date, dir: 'up'|'down', clean, h, ret, bench, excess }
for (const [code, s] of Object.entries(stocks)) {
  const weeks = weeklyDistances(s.rows.map(([date, adj]) => ({ date, adjClose: adj })));
  for (let k = 1; k < weeks.length; k++) {
    const prev = weeks[k - 1], cur = weeks[k];
    if ((prev.pct >= 0) === (cur.pct >= 0)) continue;
    // Consecutive weeks only: a halt between them is not a crossing.
    if ((Date.parse(cur.date) - Date.parse(prev.date)) / 864e5 > 14) continue;
    const signal = at.get(cur.date);
    if (signal == null || !s.ok[signal]) continue;
    const dir = cur.pct >= 0 ? 'up' : 'down';
    let clean = k > CLEAN_WEEKS;
    for (let j = k - CLEAN_WEEKS; clean && j < k; j++) if ((weeks[j].pct >= 0) !== (prev.pct >= 0)) clean = false;
    const entry = signal + 1;
    for (const h of HORIZONS) {
      if (entry + h >= N || s.px[entry] == null || s.px[entry + h] == null) continue;
      const bench = benchmark(signal, entry, h);
      if (bench == null) continue;
      const ret = s.px[entry + h] / s.px[entry] - 1;
      events.push({ code, date: cur.date, dir, clean, h, ret, bench, excess: ret - bench - COST });
    }
  }
}

// ── statistics ────────────────────────────────
function summarize(list) {
  if (!list.length) return null;
  const byMonth = new Map();
  for (const e of list) {
    const m = e.date.slice(0, 7);
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m).push(e.excess);
  }
  const monthly = [...byMonth.values()].map(mean);
  const t = monthly.length > 2 ? mean(monthly) / (sd(monthly) / Math.sqrt(monthly.length)) : null;
  return {
    n: list.length, months: monthly.length,
    ret: mean(list.map(e => e.ret)), bench: mean(list.map(e => e.bench)),
    excess: mean(list.map(e => e.excess)), med: median(list.map(e => e.excess)),
    hit: list.filter(e => e.excess > 0).length / list.length, t,
  };
}

const pc = v => (v == null ? '—' : (v >= 0 ? '+' : '−') + Math.abs(v * 100).toFixed(1) + '%');
const tx = v => (v == null ? '—' : (v >= 0 ? '' : '−') + Math.abs(v).toFixed(1));
const weeksOf = h => ({ 20: '4 wks', 65: '13 wks', 130: '26 wks' })[h];

const lines = [];
const out = s => lines.push(s);
const first = events.reduce((a, e) => (e.date < a ? e.date : a), '9999');
const last = events.reduce((a, e) => (e.date > a ? e.date : a), '');
out('# Crossing the 200-week line on the IDX: what followed');
out('');
out(`Generated by \`research/ma200w-crossings.mjs\` on ${new Date().toISOString().slice(0, 10)}. Rules are in the script's header and were fixed before the first run.`);
out(`Signals ${first} to ${last}; ${Object.keys(stocks).length} stocks with prices; ${new Set(events.map(e => e.code)).size} crossed at least once while eligible (median traded value ≥ Rp 1bn, close ≥ Rp 50).`);
out('');
out('Excess = the stock\'s return from the next session\'s close, minus the equal-weight return of every eligible stock over the same sessions, minus 0.4% costs. t is over entry months.');
out('');

for (const variant of ['every', 'clean']) {
  out(`## ${variant === 'every' ? 'Every crossing' : `Clean crossings (after ≥ ${CLEAN_WEEKS} weeks on the other side)`}`);
  out('');
  out('| Direction | Hold | Period | Events | Months | Stock | Market | Excess | Median | Beat market | t |');
  out('|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const dir of ['up', 'down']) {
    for (const h of HORIZONS) {
      const base = events.filter(e => e.dir === dir && e.h === h && (variant === 'every' || e.clean));
      for (const [from, to, label] of [...PERIODS, ['0000', '9999', '**All**']]) {
        const s = summarize(base.filter(e => e.date >= from && e.date <= to));
        if (!s) continue;
        out(`| ${dir === 'up' ? 'Climbed above' : 'Fell below'} | ${weeksOf(h)} | ${label} | ${s.n} | ${s.months} | ${pc(s.ret)} | ${pc(s.bench)} | ${pc(s.excess)} | ${pc(s.med)} | ${(s.hit * 100).toFixed(0)}% | ${tx(s.t)} |`);
      }
    }
  }
  out('');
}

// The IHSG's own crossings: listed, not tested.
const ihsgWeeks = indexWeekly(data.index.map(([date, close]) => ({ date, close })));
out('## The IHSG\'s own crossings');
out('');
out('Too few to test; what the index did over the next 13 and 26 weeks.');
out('');
out('| Week to | Crossed | IHSG vs its line | Next 13 wks | Next 26 wks |');
out('|---|---|---:|---:|---:|');
const idxAt = new Map(data.index.map(([d, c], i) => [d, i]));
for (let k = 1; k < ihsgWeeks.length; k++) {
  const [date, , , pct] = ihsgWeeks[k], prevPct = ihsgWeeks[k - 1][3];
  if ((prevPct >= 0) === (pct >= 0)) continue;
  const i = idxAt.get(date);
  const fwd = h => (data.index[i + 1 + h] ? data.index[i + 1 + h][1] / data.index[i + 1][1] - 1 : null);
  out(`| ${date} | ${pct >= 0 ? 'above' : 'below'} | ${pc(pct / 100)} | ${pc(fwd(65))} | ${pc(fwd(130))} |`);
}
out('');

const file = new URL('./ma200w-crossings-results.md', import.meta.url);
writeFileSync(file, lines.join('\n') + '\n');
console.log(lines.join('\n'));
