// Where should the Correction and Accumulation lines sit on the IDX's
// "% of stocks above their 200-day MA"? Rules fixed before the run:
//   - weekly readings (last session of each ISO week), IHSG weekly close
//   - drawdown episodes from the IHSG's running peak: an episode opens when the
//     drawdown passes 10% and closes when the index regains its old peak
//   - Correction line  = median of each ≥10% episode's lowest breadth reading
//   - Accumulation line = median of each ≥20% episode's lowest breadth reading
//   - checks, not inputs: how often a reading under each line falls inside a
//     ≥10% drawdown, and the IHSG 26/52 weeks later vs every week
//   node research/pct-above-200dma-levels.mjs history.json
import { readFileSync } from 'node:fs';

const rows = JSON.parse(readFileSync(process.argv[2], 'utf8')).filter(r => r.pctAbove200 != null && r.ihsg != null);
const isoWeek = ds => {
  const dt = new Date(ds + 'T00:00:00Z'), day = (dt.getUTCDay() + 6) % 7;
  const th = new Date(dt); th.setUTCDate(dt.getUTCDate() - day + 3);
  const y = th.getUTCFullYear();
  return y + '-' + String(Math.floor((th - Date.UTC(y, 0, 1)) / 6048e5) + 1).padStart(2, '0');
};
const wk = new Map();
for (const r of rows) wk.set(isoWeek(r.date), { date: r.date, b: r.pctAbove200, px: r.ihsg, n: r.ma200Count });
const W = [...wk.values()];
const median = v => { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pctl = (v, q) => { const s = [...v].sort((a, b) => a - b); return s[Math.round(q * (s.length - 1))]; };
const f1 = v => v == null ? '—' : v.toFixed(1);

console.log(`weeks ${W.length}, ${W[0].date} → ${W.at(-1).date}; stocks counted ${W[0].n} → ${W.at(-1).n}`);
console.log('latest', W.at(-1));
const bs = W.map(w => w.b);
console.log('percentiles', [1, 5, 10, 15, 20, 25, 50, 75, 90].map(q => `p${q} ${f1(pctl(bs, q / 100))}`).join('  '));

// Drawdown episodes
let peak = W[0].px, peakAt = 0, ep = null;
const episodes = [];
W.forEach((w, i) => {
  if (w.px >= peak) {
    if (ep) { ep.end = w.date; episodes.push(ep); ep = null; }
    peak = w.px; peakAt = i; return;
  }
  const dd = w.px / peak - 1;
  if (!ep && dd <= -0.10) ep = { peak: W[peakAt].date, peakAt, maxDD: dd, trough: w.date, minB: Infinity, minBAt: null, bAtTrough: w.b };
  if (ep) {
    if (dd < ep.maxDD) { ep.maxDD = dd; ep.trough = w.date; ep.bAtTrough = w.b; }
  }
});
if (ep) { ep.end = 'open'; episodes.push(ep); }
// Breadth low over peak → end of episode (breadth often bottoms before price).
for (const e of episodes) {
  const endIdx = e.end === 'open' ? W.length - 1 : W.findIndex(w => w.date === e.end);
  for (let i = e.peakAt; i <= endIdx; i++) if (W[i].b < e.minB) { e.minB = W[i].b; e.minBAt = W[i].date; }
}
console.log('\n≥10% drawdown episodes:');
for (const e of episodes) console.log(`  peak ${e.peak}  trough ${e.trough}  ${(e.maxDD * 100).toFixed(1)}%  breadth low ${f1(e.minB)} (${e.minBAt})  at trough ${f1(e.bAtTrough)}  end ${e.end}`);
const closed = episodes; // include open one; it has already passed 10%
const corr = median(closed.map(e => e.minB));
const bears = closed.filter(e => e.maxDD <= -0.20);
const acc = bears.length ? median(bears.map(e => e.minB)) : null;
console.log(`\nCorrection line   = median low of ${closed.length} ≥10% episodes = ${f1(corr)}`);
console.log(`Accumulation line = median low of ${bears.length} ≥20% episodes = ${f1(acc)}`);

// Checks
const inDD = W.map(() => false);
let pk = W[0].px; W.forEach((w, i) => { pk = Math.max(pk, w.px); inDD[i] = w.px / pk - 1 <= -0.10; });
const fwd = (i, h) => i + h < W.length ? W[i + h].px / W[i].px - 1 : null;
const mean = v => v.reduce((a, b) => a + b, 0) / v.length;
const pct = v => v == null || Number.isNaN(v) ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(1) + '%';
const base26 = W.map((_, i) => fwd(i, 26)).filter(v => v != null), base52 = W.map((_, i) => fwd(i, 52)).filter(v => v != null);
console.log(`\nbase: every week  +26w ${pct(mean(base26))}  +52w ${pct(mean(base52))}  (${base26.length}/${base52.length} weeks)`);
for (const L of [...new Set([10, 15, 20, 25, 30, 35, Math.round(corr), acc && Math.round(acc)])].filter(Boolean).sort((a, b) => a - b)) {
  const idx = W.map((w, i) => w.b < L ? i : -1).filter(i => i >= 0);
  if (!idx.length) { console.log(`  < ${L}: never`); continue; }
  const prec = idx.filter(i => inDD[i]).length / idx.length;
  const hit = closed.filter(e => e.minB < L).length;
  // first week under the line after ≥13 weeks above it (an "entry")
  const entries = idx.filter((i, k) => k === 0 || i - idx[k - 1] > 13);
  const r26 = entries.map(i => fwd(i, 26)).filter(v => v != null), r52 = entries.map(i => fwd(i, 52)).filter(v => v != null);
  const all26 = idx.map(i => fwd(i, 26)).filter(v => v != null);
  console.log(`  < ${String(L).padStart(2)}: ${(idx.length / W.length * 100).toFixed(1).padStart(4)}% of weeks, ${(prec * 100).toFixed(0)}% in a ≥10% drawdown, reached by ${hit}/${closed.length} episodes; ` +
    `entries ${entries.length} (${entries.map(i => W[i].date.slice(0, 7)).join(' ')}) → +26w ${pct(mean(r26))} +52w ${pct(mean(r52))}; any week under: +26w ${pct(mean(all26))}`);
}
// Year by year range, to see drift (survivorship, the floor stocks)
const byYear = {};
for (const w of W) (byYear[w.date.slice(0, 4)] ??= []).push(w.b);
console.log('\nby year (min / median / max):');
for (const [y, v] of Object.entries(byYear)) console.log(`  ${y}  ${f1(Math.min(...v))} / ${f1(median(v))} / ${f1(Math.max(...v))}`);
