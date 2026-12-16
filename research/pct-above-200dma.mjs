// Build the full daily history of "% of IDX stocks above their 200-day MA"
// with the same fetch and fold as the breadth refresh (Yahoo only, no AWS).
// Writes [{date, ihsg, above200, ma200Count, pctAbove200}] to the file given.
//   node research/pct-above-200dma.mjs /path/out.json
import { writeFileSync } from 'node:fs';
import { fetchChart, fetchQuotes, computeSeries, foldTicker, foldAboveMa } from '../backend/scrapers/yahoo.js';
import { getAllTickers } from '../backend/lib/tickers.js';

const DAYS_BACK = 6100;
const out = process.argv[2];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tickers = await getAllTickers();
const index = await fetchChart('^JKSE', DAYS_BACK);
const dayMap = {};
for (let i = 0; i < tickers.length; i += 6) {
  const batch = await Promise.all(tickers.slice(i, i + 6).map(t => fetchQuotes(t, DAYS_BACK)));
  for (const quotes of batch) {
    if (quotes.length < 10) continue;
    foldTicker(dayMap, quotes);
    foldAboveMa(dayMap, quotes);
  }
  if (i % 120 === 0) console.error(`${i}/${tickers.length}`);
  await sleep(1500);
}
const ihsg = Object.fromEntries(index.map(b => [b.date, b.close]));
const rows = computeSeries(Object.values(dayMap))
  .map(({ date, above200, ma200Count, pctAbove200 }) => ({ date, ihsg: ihsg[date] ?? null, above200, ma200Count, pctAbove200 }));
writeFileSync(out, JSON.stringify(rows));
console.error(`wrote ${rows.length} sessions`);
