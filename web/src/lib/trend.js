// ══════════════════════════════════════════════════════════════════
// Trend Line — the IHSG and every stock against its own 200-week line.
// The backend computes the readings (scrapers/ma200w.js): each stock's
// distance and its last 26 weekly distances, the IHSG's weekly distance since
// 2014, and the market-wide share above the line, day by day. This page leads
// with the index, charts the long record, places every stock on one scale
// with a four-week trail (explorer.js, shared with Valuation), and lists who
// crossed. Names come from Yahoo: text only.
// ══════════════════════════════════════════════════════════════════
import { SeriesChart, linkCharts } from './charts.js';
import { getJson, setFreshness, setFreshnessError, debounce, sparkline, svgEl } from './shared.js';
import { dataTable } from './table.js';
import { mount } from './explorer.js';
import { whole, pct, dateText, shortName, NONE } from './format.js';
// The site's one week convention, so a daily reading and the IHSG's weekly one
// meet in the same row.
import { isoWeek } from '../../../backend/lib/dates.js';

const $ = id => document.getElementById(id);
const NEAR = 5;     // ±% of the line that counts as near (summarizeMa200w's band)
const CROSS = 4;    // weeks a crossing stays news
const tone = v => (v == null ? null : v >= 0 ? 'td-positive' : 'td-negative');
const pctText = v => (v == null ? NONE : pct(v));
const monthYear = ds => new Date(ds + 'T00:00:00Z').toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });

// Which side of its line a stock is on and for how long, from its weekly
// distances (oldest first, the last this week's): `run` weeks on this side,
// this week included; `full` when the whole trail is on it (so "or more").
function sideOf(weeks) {
  const n = weeks?.length || 0;
  if (!n) return null;
  const above = weeks[n - 1] >= 0;
  let k = n - 2;
  while (k >= 0 && (weeks[k] >= 0) === above) k--;
  return { above, run: n - 1 - k, full: k < 0 };
}
const crossed = s => s && !s.full && s.run <= CROSS;
function sideText(s) {
  if (!s) return NONE;
  const where = s.above ? 'above' : 'below';
  if (s.full) return `${where} for ${s.run}+ weeks`;
  if (s.run === 1) return `crossed ${where} this week`;
  return `${where} for ${s.run} weeks`;
}

let stocks = [];       // one per stock with a line, for the chart and tables
let weeks = [];        // the long record, one row a week
let band = 'all';
let universe = 'index';

// ══════════════  THE INDEX  ══════════════
function renderHero(ihsg, trend) {
  const last = ihsg[ihsg.length - 1];
  if (last) {
    const [date, close, line, dist] = last;
    $('hero-date').textContent = dateText(date);
    const fig = $('ihsg-dist');
    fig.textContent = pct(dist);
    fig.classList.add(dist >= 0 ? 'up' : 'down');
    // How long the index has been on this side of its line.
    let run = 0;
    for (let i = ihsg.length - 1; i >= 0 && (ihsg[i][3] >= 0) === (dist >= 0); i--) run++;
    const full = run === ihsg.length;
    $('ihsg-verdict').textContent = `${dist >= 0 ? 'Above' : 'Below'} its line for ${run}${full ? '+' : ''} week${run === 1 ? '' : 's'}`;
    $('ihsg-close').textContent = close.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    $('ihsg-line').textContent = whole(line);
    const low = ihsg.reduce((a, b) => (b[3] < a[3] ? b : a)), high = ihsg.reduce((a, b) => (b[3] > a[3] ? b : a));
    // The figure, and under it when: a short line each, never a wrap mid-phrase.
    for (const [id, [d, , , v]] of [['ihsg-low', low], ['ihsg-high', high]]) {
      const when = document.createElement('span');
      when.className = 'hero-when';
      when.textContent = monthYear(d);
      $(id).replaceChildren(pct(v), when);
    }
  } else {
    $('ihsg-verdict').textContent = 'The index line arrives with the next daily refresh.';
  }

  // The market: one vote each, then by weight, then the crossings.
  const n = stocks.length;
  const above = stocks.filter(s => s.pct >= 0).length;
  $('above-pct').textContent = n ? (above / n * 100).toFixed(1) + '%' : NONE;
  $('above-note').textContent = `${above} of ${n} stocks, one vote each`;
  const recent = trend.slice(-260).map(t => 100 - t.pctBelow);
  sparkline($('above-spark'), recent, { ref: 50 });
  const members = stocks.filter(s => s.weight > 0);
  const wTotal = members.reduce((a, s) => a + s.weight, 0);
  if (wTotal > 0) {
    const wAbove = members.filter(s => s.pct >= 0).reduce((a, s) => a + s.weight, 0);
    $('above-w').textContent = (wAbove / wTotal * 100).toFixed(1) + '%';
    $('above-w-note').textContent = `of the ${members.length} members with a line, by their weight in the IHSG`;
  }
  $('n-near').textContent = stocks.filter(s => Math.abs(s.pct) <= NEAR).length;
  for (const [id, up] of [['n-up', true], ['n-down', false]]) {
    const list = stocks.filter(s => crossed(s.side) && s.side.above === up).sort(byWeight);
    $(id).textContent = stocks.some(s => s.side) ? list.length : NONE;
    const heavy = list.filter(s => s.weight > 0).slice(0, 3).map(s => s.ticker);
    if (heavy.length) $(id + '-note').textContent = `Heaviest: ${heavy.join(', ')}`;
  }
  const sorted = stocks.map(s => s.pct).sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)];
  const medEl = $('median-dist');
  medEl.textContent = pctText(med);
  if (med != null) medEl.classList.add(med >= 0 ? 'up' : 'down');
}
const byWeight = (a, b) => (b.weight ?? -1) - (a.weight ?? -1) || Math.abs(a.pct) - Math.abs(b.pct);

// ══════════════  FIG. I: THE LONG RECORD  ══════════════
// One row a week: the IHSG's weekly reading, and the market's share above
// the line on that week's last session (the API keeps the last year daily;
// the last reading of each week wins).
function buildWeeks(ihsg, trend) {
  const byWeek = new Map();
  for (const [date, close, line, dist] of ihsg) byWeek.set(isoWeek(date), { date, ihsg: close, ihsgLine: line, ihsgPct: dist, pctAbove: null });
  for (const t of trend) {
    const k = isoWeek(t.date);
    const row = byWeek.get(k) || { date: t.date, ihsg: null, ihsgLine: null, ihsgPct: null };
    row.pctAbove = Math.round((100 - t.pctBelow) * 10) / 10;
    row.universe = t.universeCount;
    byWeek.set(k, row);
  }
  return [...byWeek.values()].sort((a, b) => a.date.localeCompare(b.date));
}

const charts = {};
let span = 'all';
function renderHistory() {
  if (!charts.ihsg) {
    charts.ihsg = new SeriesChart($('ihsg-chart'), $('ihsg-tip'), { field: 'ihsgPct', tipLabel: 'IHSG vs its line', unit: '%', ref: 0, tipAd: false });
    charts.share = new SeriesChart($('share-chart'), $('share-tip'), { field: 'pctAbove', tipLabel: 'stocks above', unit: '%', ref: 50, yMin: 0, yMax: 100, tipAd: false });
    linkCharts([charts.ihsg, charts.share]);
  }
  const rows = span === 'all' ? weeks : weeks.slice(-Number(span));
  charts.ihsg.setData(rows);
  charts.share.setData(rows);
}

const weeksTable = dataTable({
  table: $('weeks-table'), sort: { key: 'date', dir: -1 },
  count: $('weeks-count'), more: $('weeks-more'), noun: ['week', 'weeks'],
  cols: [
    { key: 'date', head: 'Week to', desc: "The week's last session", get: d => d.date, num: false },
    { key: 'ihsg', head: 'IHSG', desc: 'The index at the week\'s close', get: d => (d.ihsg == null ? NONE : whole(d.ihsg)) },
    { key: 'ihsgLine', head: 'Its line', desc: "The index's 200-week average", get: d => (d.ihsgLine == null ? NONE : whole(d.ihsgLine)), phone: false },
    { key: 'ihsgPct', head: 'IHSG vs line', desc: 'How far the index sits from its own line', get: d => pctText(d.ihsgPct), cls: d => tone(d.ihsgPct) },
    { key: 'pctAbove', head: 'Stocks above', desc: 'Share of stocks above their own line, one vote each', get: d => (d.pctAbove == null ? NONE : d.pctAbove.toFixed(1) + '%') },
  ],
});

// ══════════════  FIG. II: EVERY STOCK  ══════════════
// One measure for the shared chart: the price against its line, on a log
// scale (a doubling a step), with a trail from four weeks ago.
const LINE = {
  line: {
    label: 'Against its line', caption: '',
    lo: 0.25, hi: 4, ticks: [0.25, 0.5, 0.75, 1.5, 2, 4], phone: [0.25, 0.5, 2, 4],
    fmt: v => pct((v - 1) * 100, 0),
    ends: ['← below its line', 'above its line →'],
    past: ['a price under a quarter of its line', 'a price over four times its line'],
    v: c => c.ratio,
    from: c => c.ratio4,
    ref: () => ({ v: 1, label: 'The 200-week line' }),
    med: () => null,
    why: () => 'no line',
  },
};

const BANDS = {
  all: { pass: null, caption: 'Every stock with a line. Climbed above and fell below mean in the last four weeks.' },
  up: { pass: s => crossed(s.side) && s.side.above, caption: 'Stocks whose weekly close climbed above their line in the last four weeks.' },
  down: { pass: s => crossed(s.side) && !s.side.above, caption: 'Stocks whose weekly close fell below their line in the last four weeks.' },
  near: { pass: s => Math.abs(s.pct) <= NEAR, caption: 'Stocks within 5% of their line, either side.' },
};

let picked = null;
function renderCard(s) {
  const card = $('stock-card');
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  if (!s) { card.replaceChildren(el('p', 'cc-empty', 'Pick a stock in the chart, or search for one above.')); return; }
  const head = el('div', 'cc-head');
  head.append(el('p', 'cc-code', s.ticker), el('h3', 'cc-name', s.name ? shortName(s.name) : s.ticker));
  const meta = el('p', 'cc-meta', [s.sector, s.weight != null ? `${s.weight.toFixed(2)}% of the IHSG` : 'not in the IHSG', `Rp${whole(s.price)}`].filter(Boolean).join(' · '));
  const figs = el('dl', 'cc-figs');
  const was = s.weeks?.length > CROSS ? s.weeks[s.weeks.length - 1 - CROSS] : null;
  const moved = was == null ? null : s.pct - was;
  const lines = [
    ['From its line', pct(s.pct), `${s.pct >= 0 ? 'above' : 'below'} its 200-week line of Rp${whole(s.line)}`],
    ['Four weeks ago', pctText(was), moved == null ? 'Too little history yet.' : `${moved >= 0 ? 'up' : 'down'} ${Math.abs(moved).toFixed(1)} points since`],
    ['Side of the line', s.side ? (s.side.above ? 'Above' : 'Below') : NONE, s.side ? sideText(s.side) : ''],
  ];
  for (const [label, value, note] of lines) {
    const row = el('div');
    const dd = el('dd');
    dd.append(el('b', null, value));
    if (note) dd.append(el('span', null, note));
    row.append(el('dt', null, label), dd);
    figs.appendChild(row);
  }
  // The trail itself: 26 weeks of distance, the line as a dashed rule.
  const row = el('div');
  const dd = el('dd');
  dd.appendChild(trailChart(s.weeks || []));
  dd.append(el('span', null, `${s.weeks?.length || 0} weeks, the dashed rule its line`));
  row.append(el('dt', null, 'The last half year'), dd);
  figs.appendChild(row);
  card.replaceChildren(head, meta, figs, el('p', 'cc-asof', s.asOf ? `Weekly closes to ${dateText(s.asOf)}` : ''));
}

function trailChart(values) {
  const w = 150, h = 44, pad = 3;
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, class: 'cc-trail', 'aria-hidden': 'true' });
  if (values.length < 2) return svg;
  const lo = Math.min(0, ...values), hi = Math.max(0, ...values);
  const span = hi - lo || 1;
  const x = i => pad + i * (w - 2 * pad) / (values.length - 1);
  const y = v => pad + (h - 2 * pad) * (hi - v) / span;
  svg.appendChild(svgEl('line', { x1: pad, x2: w - pad, y1: y(0), y2: y(0), class: 'cc-trail-line' }));
  svg.appendChild(svgEl('polyline', { points: values.map((v, i) => `${x(i)},${y(v)}`).join(' '), class: `cc-trail-path ${values[values.length - 1] >= 0 ? 'up' : 'down'}` }));
  svg.appendChild(svgEl('circle', { cx: x(values.length - 1), cy: y(values[values.length - 1]), r: 2.6, class: `cc-trail-dot ${values[values.length - 1] >= 0 ? 'up' : 'down'}` }));
  return svg;
}

function renderReadout(s) {
  const out = $('bx-readout');
  if (!s) { out.textContent = 'Hover or tap a dot to read its stock.'; return; }
  const b = document.createElement('b');
  b.textContent = s.ticker;
  const was = s.weeks?.length > CROSS ? s.weeks[s.weeks.length - 1 - CROSS] : null;
  out.replaceChildren(b, ` ${s.name ? shortName(s.name) : ''} · ${pct(s.pct)} from its line${was == null ? '' : `, ${pct(was)} four weeks ago`}`);
}

const explorer = mount($('bx-svg'), {
  metrics: LINE,
  onSelect: s => { picked = s; renderCard(s); renderReadout(s); },
  onHover: s => renderReadout(s || picked),
});

const COLS = [
  { key: 'ticker', head: 'Code', desc: 'IDX ticker', get: d => d.ticker, num: false, title: d => d.name || '' },
  { key: 'name', head: 'Company', desc: 'Registered name', get: d => (d.name ? shortName(d.name) : NONE), title: d => d.name || '', num: false, wide: true, phone: false },
  { key: 'weight', head: 'In IHSG', desc: 'Share of the IHSG; blank if it is not in the index', get: d => (d.weight == null ? NONE : d.weight < 0.005 ? '<0.01%' : d.weight.toFixed(2) + '%'), phone: false },
  { key: 'pct', head: 'Now', desc: 'How far the price sits from its own 200-week line', get: d => pct(d.pct), cls: d => tone(d.pct) },
  { key: 'was', head: '4 wks ago', desc: 'The same, four weekly closes ago', get: d => pctText(d.was), cls: d => tone(d.was) },
];
const table = dataTable({
  table: $('data-table'), sort: { key: 'weight', dir: -1 },
  count: $('row-count'), more: $('row-more'), noun: ['stock', 'stocks'],
  cols: [
    ...COLS.slice(0, 2),
    { key: 'sector', head: 'Sector', desc: 'Yahoo Finance sector', get: d => d.sector || NONE, num: false, phone: false },
    COLS[2],
    { key: 'price', head: 'Price', desc: 'Latest close, rupiah', get: d => whole(d.price), phone: false },
    { key: 'line', head: '200-week line', desc: 'The average of the last 200 weekly closes, rupiah', get: d => whole(d.line), phone: false },
    ...COLS.slice(3),
    { key: 'run', head: 'Side', desc: 'Which side of its line, and for how many weeks', get: d => sideText(d.side), num: false, phone: false,
      sortValue: d => (d.side ? (d.side.above ? 1 : -1) * d.side.run : null) },
  ],
});
const crossTables = Object.fromEntries(['up', 'down'].map(k => [k, dataTable({
  table: $(`${k}-table`), sort: { key: 'weight', dir: -1 }, pageSize: 12,
  more: $(`${k}-more`), noun: ['stock', 'stocks'], cols: COLS,
})]));

function applyFilters() {
  const query = $('search-input').value.trim().toLowerCase();
  const all = universe === 'all';
  const found = s => !query || s.ticker.toLowerCase().includes(query) || (s.name || '').toLowerCase().includes(query);
  const pass = BANDS[band].pass;
  table.render(stocks.filter(s => (all || s.weight != null || (query && found(s))) && found(s) && (!pass || pass(s))), { reset: true });
  explorer.draw(stocks, { metric: 'line', index: null, sector: '', query, all, pass });
  $('band-caption').textContent = BANDS[band].caption;
  const exact = query && stocks.find(s => s.ticker.toLowerCase() === query);
  if (exact) explorer.select(exact.ticker);
}

function renderCrossings() {
  for (const [k, up] of [['up', true], ['down', false]]) {
    const list = stocks.filter(s => crossed(s.side) && s.side.above === up);
    crossTables[k].render(list, { reset: true });
    $(`${k}-count`).textContent = list.length ? `· ${list.length}` : '';
  }
}

// A row in the crossings or the full table picks its stock in Fig. II.
for (const id of ['up-table', 'down-table', 'data-table']) {
  $(id).addEventListener('click', e => {
    const code = e.target.closest('tr')?.cells?.[0]?.textContent;
    const s = code && stocks.find(x => x.ticker === code);
    if (!s) return;
    if (s.weight == null && universe !== 'all') setUniverse('all');
    explorer.select(s.ticker);
    $('stocks-title').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  });
}

function setUniverse(u) {
  universe = u;
  for (const b of document.querySelectorAll('#universe button')) b.setAttribute('aria-pressed', String(b.dataset.universe === u));
  applyFilters();
}

// ══════════════  LOAD  ══════════════
async function load() {
  try {
    const payload = await getJson('/api/ma200w');
    if (!payload.success || !payload.data?.length) { setFreshness(null); $('ihsg-verdict').textContent = 'No readings on record yet.'; return; }
    const trend = (payload.trend || []).slice().sort((a, b) => a.date.localeCompare(b.date));
    const ihsg = payload.ihsg || [];
    stocks = payload.data.map(r => {
      const was = r.weeks?.length > CROSS ? r.weeks[r.weeks.length - 1 - CROSS] : null;
      return {
        ticker: r.ticker, name: r.name || null, sector: r.sector || null, weight: r.w ?? null,
        price: r.price, line: r.ma200w, pct: r.pctFromMa, asOf: r.asOf, weeks: r.weeks || null,
        ratio: 1 + r.pctFromMa / 100, ratio4: was == null ? null : 1 + was / 100, was,
        side: sideOf(r.weeks), run: null,
      };
    });
    const latest = stocks.reduce((a, s) => (s.asOf > a ? s.asOf : a), '');
    $('price-date').textContent = latest ? dateText(latest) : NONE;
    $('universe-count').textContent = stocks.length;
    $('member-count').textContent = stocks.filter(s => s.weight != null).length;
    setFreshness(trend.length ? trend[trend.length - 1].date : payload.updatedAt?.slice(0, 10));
    weeks = buildWeeks(ihsg, trend);
    renderHero(ihsg, trend);
    renderHistory();
    weeksTable.render(weeks.filter(w => w.ihsgPct != null || w.pctAbove != null), { reset: true });
    // Before the first refresh that names the index's members, show everyone.
    if (!stocks.some(s => s.weight != null)) setUniverse('all');
    else applyFilters();
    renderCrossings();
    const first = stocks.filter(s => s.weight != null).sort(byWeight)[0] || stocks[0];
    if (first) explorer.select(first.ticker);
  } catch (err) {
    console.error('Failed to load 200-week readings:', err);
    setFreshnessError(err.message);
  }
}

// ── Controls ──
for (const b of document.querySelectorAll('#band button')) b.addEventListener('click', () => {
  band = b.dataset.band;
  for (const o of document.querySelectorAll('#band button')) o.setAttribute('aria-pressed', String(o === b));
  applyFilters();
});
for (const b of document.querySelectorAll('#universe button')) b.addEventListener('click', () => setUniverse(b.dataset.universe));
for (const b of document.querySelectorAll('#span button')) b.addEventListener('click', () => {
  span = b.dataset.span;
  for (const o of document.querySelectorAll('#span button')) o.setAttribute('aria-pressed', String(o === b));
  renderHistory();
});
$('search-input').addEventListener('input', debounce(applyFilters, 150));

load();
