// ──────────────────────────────────────────────
// Breadth & Momentum — how broad the market's trend is, over months.
// Everything here is derived in the browser from /api/ad (indicators.js);
// the reading period slices what the charts and the record show.
// ──────────────────────────────────────────────
import { SeriesChart, linkCharts } from './charts.js';
import { getJson, setFreshness, setFreshnessError, debounce, sparkline } from './shared.js';
import { PCT_SMOOTH_WINDOW, THRUST_RULES, ABOVE200_LEVELS, attachAll } from './indicators.js';
import { isoWeek } from '../../../backend/lib/dates.js';
import { dataTable } from './table.js';
import { UP, DOWN, INK, GOLD, SLATE, UP_WASH, INK_WASH } from './palette.js';
import { dayText, ordinal, pctOf, signed, fixed, whole } from './format.js';
import { mean } from '../../../backend/lib/stats.js';

let allData = [];
let range = '252';  // the reading period: trailing sessions, 'ytd', or '0' for all
const panels = {};  // panel id → SeriesChart (built once, re-fed on every render)

// ── Init ──
document.querySelectorAll('#period button').forEach(btn => btn.addEventListener('click', () => {
  range = btn.dataset.range;
  document.querySelectorAll('#period button').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
  renderAll();
}));
document.getElementById('date-filter').addEventListener('input', debounce(() => renderTable(getFilteredData(), { reset: true })));
document.querySelectorAll('.figure-legend input[type=checkbox]').forEach(cb => cb.addEventListener('change', applyMaToggles));

// Show/hide breadth lines from the legend chips (unchecked → hidden key).
function applyMaToggles() {
  if (!panels.adline) return;
  const hidden = new Set();
  document.querySelectorAll('.figure-legend input[type=checkbox]')
    .forEach(cb => { if (!cb.checked) hidden.add(cb.dataset.key); });
  panels.adline.setHidden(hidden);
}

// ── Fetch ──
async function fetchData() {
  try {
    const data = await getJson('/api/ad');
    if (!data.success || !data.data?.length) { setFreshness(null); return; }
    allData = data.data;
    attachAll(allData);
    setFreshness(allData[allData.length - 1].date);
    renderAll();
  } catch (err) {
    console.error('Fetch error:', err);
    setFreshnessError(err.message);
  }
}

function getFilteredData() {
  if (range === 'ytd') {
    // Anchor YTD to the newest session's year, not the browser's local year.
    const latestYear = allData.length ? allData[allData.length - 1].date.slice(0, 4) : new Date().getFullYear();
    return allData.filter(d => d.date >= latestYear + '-01-01');
  }
  const n = parseInt(range, 10);
  return n ? allData.slice(-n) : allData;
}

function renderAll() {
  const data = getFilteredData();
  renderCards();
  renderPanels(data);
  renderTable(data);
}

// ── Chart panels ──
// The page draws each legend once, in the figure head. Neutral bands (INK_WASH)
// mark a notable region that is neither bullish nor bearish.
const PANEL_SPECS = {
  adline: {
    field: 'pctAdvancingMA', rawField: 'pctAdvancing', tipLabel: `${PCT_SMOOTH_WINDOW}-day avg`, ref: 50, unit: '%',
    overlays: [
      { field: 'pctAdvancingMA100', color: GOLD, width: 1.4, label: '100-day' },
      { field: 'pctAdvancingMA200', color: SLATE, width: 1.6, label: '200-day' },
    ],
  },

  // Like StockCharts' $NAA200R: the weekly reading, ink while rising and red
  // while falling, over the IHSG drawn as a grey area on its own log scale.
  above200: {
    field: 'pctAbove200Line', tipField: 'pctAbove200W', tipLabel: 'Above 200d (week)', unit: '%',
    area: false, trend: true, lineColor: INK, yMin: 0, tipAd: false,
    backdrop: { field: 'ihsg', label: 'IHSG' },
    levels: [
      { value: ABOVE200_LEVELS.correction, color: GOLD, label: 'Correction' },
      { value: ABOVE200_LEVELS.accumulate, color: DOWN, label: 'Accumulation' },
    ],
  },

  zbt: {
    field: 'zbt', tipLabel: '10-day EMA',
    ref: 50, unit: '%', yMin: 20, yMax: 70, markField: 'idxThrust',
    zones: [
      { from: -Infinity, to: 40, fill: INK_WASH },                   // oversold setup
      { from: THRUST_RULES.idxThrust, to: Infinity, fill: UP_WASH }, // Jakarta rule
      { from: THRUST_RULES.thrust, to: Infinity, fill: UP_WASH },    // Zweig's bar, stacks darker
    ],
  },

  // Neutral bands and plain lines: the reading is where the lines sit against
  // 20 and 80, and a red/green split at 50 on top of the bands only muddied it.
  stoch: {
    field: 'stochK', area: false, lineColor: INK, tipLabel: '%K',
    ref: 50, yMin: 0, yMax: 100, tipAd: false,
    overlays: [{ field: 'stochD', color: SLATE, width: 1.6, label: '%D' }],
    zones: [
      { from: 0, to: 20, fill: INK_WASH },
      { from: 80, to: 100, fill: INK_WASH },
    ],
  },

  shinohara: {
    field: 'shinSpread', tipLabel: 'Weak − Strong',
    ref: 0, tipAd: false,
    zones: [{ from: 100, to: Infinity, fill: UP_WASH }],
  },
};

// Built once, the first time there is data; every panel shares the same rows,
// so a hover on any marks the same session on all of them.
function renderPanels(data) {
  if (!Object.keys(panels).length) {
    for (const [id, spec] of Object.entries(PANEL_SPECS)) {
      const host = document.getElementById(id + '-chart');
      if (host) panels[id] = new SeriesChart(host, document.getElementById(id + '-tip'), spec);
    }
    linkCharts(Object.values(panels));
  }
  for (const chart of Object.values(panels)) chart.setData(data);
  applyMaToggles();
}


// ── Headline and tiles ──

function renderCards() {
  if (!allData.length) return;
  const at = allData.length - 1;
  const latest = allData[at];
  const pa = latest.pctAdvancing;
  document.getElementById('hero-date').textContent = dayText(latest.date);
  if (pa != null) {
    const broad = pa >= 50;
    const heroNum = document.getElementById('pct-advancing');
    heroNum.textContent = pa.toFixed(1) + '%';
    heroNum.style.color = broad ? UP : DOWN;
    const verdict = document.getElementById('pct-verdict');
    verdict.textContent = broad ? 'A broad advance' : 'A narrowing market';
    verdict.style.color = broad ? UP : DOWN;
    const hist = allData.map(d => d.pctAdvancing).filter(v => v != null);
    document.getElementById('pct-percentile').textContent = ordinal(Math.round(hist.filter(v => v < pa).length / hist.length * 100));
  }
  if (latest.pctAdvancingMA != null) document.getElementById('pct-advancing-ma').textContent = latest.pctAdvancingMA.toFixed(1) + '%';

  renderAbove200Copy();

  // Fig. III (Zweig) figures — computed, never hardcoded.
  const peak = Math.max(...allData.map(d => d.zbt).filter(v => v != null));
  document.getElementById('zbt-record').textContent = peak.toFixed(1) + '%';
  const hits = allData.filter(d => d.thrust);
  const years = [...new Set(hits.map(d => d.date.slice(0, 4)))].join(' and ');
  document.getElementById('zbt-count').textContent = hits.length === 0 ? 'not once'
    : hits.length === 1 ? `once, in ${years}`
    : hits.length === 2 ? `twice, both in ${years}`
    : `${hits.length} times, in ${years}`;
  // Jakarta rule: count episodes (≥63 sessions apart) and compare the IHSG's
  // six-month return after each with an ordinary day's.
  const H = 126;
  const fwd = i => i + H < allData.length && allData[i].ihsg && allData[i + H].ihsg ? allData[i + H].ihsg / allData[i].ihsg - 1 : null;
  const idx = allData.map((d, i) => d.idxThrust ? i : -1).filter(i => i >= 0);
  const episodes = idx.filter((i, k) => k === 0 || i - idx[k - 1] > 63);
  const after = episodes.map(fwd).filter(v => v != null);
  const base = allData.map((_, i) => fwd(i)).filter(v => v != null);
  document.getElementById('idx-count').textContent = `${episodes.length} episodes`;
  document.getElementById('idx-after').textContent = after.length ? pctOf(mean(after)) : '—';
  document.getElementById('idx-base').textContent = base.length ? pctOf(mean(base)) : '—';

  document.getElementById('universe-count').textContent = latest.advances + latest.declines + latest.unchanged;

  // Tiles: the latest value, and its last 30 sessions as a sparkline.
  const recent = allData.slice(Math.max(0, at - 29), at + 1);
  const tiles = [
    ['advances', latest.advances, null, d => d.advances, 'up'],
    ['declines', latest.declines, null, d => d.declines, 'down'],
    ['unchanged', latest.unchanged, null, d => d.unchanged, ''],
    ['ratio', latest.ratio.toFixed(2), 1, d => d.ratio, latest.ratio >= 1 ? 'up' : 'down'],
    ['spread', signed(latest.spread, 0), 0, d => d.spread, latest.spread >= 0 ? 'up' : 'down'],
    ['mcclellan', signed(latest.mcClellan, 1), 0, d => d.mcClellan, latest.mcClellan >= 0 ? 'up' : 'down'],
  ];
  for (const [id, text, ref, get, tone] of tiles) {
    const el = document.getElementById(id);
    el.textContent = text;
    el.className = 'tile-value ' + tone;
    sparkline(document.getElementById(id + '-spark'), recent.map(get), { ref });
  }
}


// Fig. II copy: the latest reading and how rare it is, computed from the record.
function renderAbove200Copy() {
  const latest = allData.findLast(d => d.pctAbove200 != null);
  if (!latest) return;
  // One entry per week: its reading and the IHSG's drawdown from its running peak.
  const weeks = [];
  let peak = -Infinity, prev = null;
  for (const d of allData) {
    if (d.ihsg != null) peak = Math.max(peak, d.ihsg);
    if (d.pctAbove200W == null || d.ihsg == null) continue;
    const key = isoWeek(d.date);
    if (key !== prev) weeks.push({ b: d.pctAbove200W, dd: 0 });
    weeks[weeks.length - 1].dd = d.ihsg / peak - 1;
    prev = key;
  }
  const v = latest.pctAbove200;
  const set = (id, text) => { const n = document.getElementById(id); if (n) n.textContent = text; };
  set('a200-now', fixed(v, 1) + '%');
  set('a200-date', dayText(latest.date));
  set('a200-zone', v < ABOVE200_LEVELS.accumulate ? 'in the accumulation zone'
    : v < ABOVE200_LEVELS.correction ? 'in the correction zone' : 'above both lines');
  const lower = weeks.filter(w => w.b <= v).length;
  set('a200-rank', lower <= 1 ? 'the lowest weekly reading on record'
    : `at or below it in ${lower} of ${weeks.length.toLocaleString('en-US')} weeks on record`);
  for (const [id, line] of [['a200-acc', ABOVE200_LEVELS.accumulate], ['a200-corr', ABOVE200_LEVELS.correction]]) {
    const under = weeks.filter(w => w.b < line);
    const inDrawdown = under.filter(w => w.dd <= -0.10).length;
    set(id, under.length ? `${under.length} weeks, ${Math.round(inDrawdown / under.length * 100)}% of them with the IHSG 10% or more off its high` : 'never');
  }
}


// ── The daily record ──
const num = (v, dp = 1) => (v == null ? '—' : fixed(v, dp));
const above = (ref) => (v) => v == null ? null : (v >= ref ? 'td-positive' : 'td-negative');

// Columns in groups, so sixteen of them read as four questions. Green/red
// only where it means more rose than fell (spread, % Adv, McClellan): colouring
// every column at its midpoint turned the table into a red-green wall.
const TABLE_GROUPS = [
  { head: '', cols: [
    { key: 'date', head: 'Date', desc: 'Trading session', get: d => d.date, num: false },
    { key: 'ihsg', head: 'IHSG', desc: 'Index close', get: d => whole(d.ihsg) },
  ] },
  { head: 'The count', cols: [
    { key: 'advances', head: 'Adv', desc: 'Companies that closed higher', get: d => d.advances },
    { key: 'declines', head: 'Dec', desc: 'Companies that closed lower', get: d => d.declines },
    { key: 'unchanged', head: 'Unch', desc: 'Closed flat, or did not trade', get: d => d.unchanged },
    { key: 'spread', head: 'Spread', desc: 'Advances minus declines', get: d => signed(d.spread, 0), cls: d => above(0)(d.spread) },
    { key: 'ratio', head: 'Ratio', desc: 'Advances per decline; 1.00 is even', get: d => num(d.ratio, 2) },
  ] },
  { head: 'Breadth', cols: [
    { key: 'pctAdvancing', head: '% Adv', desc: 'Share of trading companies that rose; 50% is neutral', get: d => d.pctAdvancing == null ? '—' : num(d.pctAdvancing) + '%', cls: d => above(50)(d.pctAdvancing) },
    { key: 'pctAdvancingMA', head: '20d', desc: '20-day average of % Advancing', get: d => num(d.pctAdvancingMA) },
    { key: 'pctAdvancingMA100', head: '100d', desc: '100-day average of % Advancing', get: d => num(d.pctAdvancingMA100) },
    { key: 'pctAdvancingMA200', head: '200d', desc: '200-day average of % Advancing', get: d => num(d.pctAdvancingMA200) },
    { key: 'pctAbove200', head: '>200d', desc: 'Share of stocks above their own 200-day moving average', get: d => (d.pctAbove200 == null ? '—' : num(d.pctAbove200) + '%') },
    { key: 'zbt', head: 'ZBT', desc: 'Zweig Breadth Thrust: 10-day EMA of % Advancing', get: d => num(d.zbt) },
    { key: 'mcClellan', head: 'McClellan', desc: '19 less 39-day EMA of the spread; 0 is neutral', get: d => signed(d.mcClellan, 1), cls: d => above(0)(d.mcClellan) },
  ] },
  { head: 'Momentum (weekly)', cols: [
    { key: 'stochK', head: '%K', desc: 'Weekly stochastic (15,3,3)', get: d => num(d.stochK) },
    { key: 'stochD', head: '%D', desc: 'Three-week average of %K', get: d => num(d.stochD) },
    { key: 'shinSpread', head: 'W−S', desc: 'Shinohara Weak minus Strong; above 100 extremely oversold', get: d => num(d.shinSpread) },
  ] },
];

const dateQuery = () => document.getElementById('date-filter').value.trim();
const record = dataTable({
  table: document.getElementById('data-table'),
  groups: TABLE_GROUPS,
  sort: { key: 'date', dir: -1 }, // most recent session first
  count: document.getElementById('record-count'),
  more: document.getElementById('record-more'),
  noun: ['session', 'sessions'],
  countText: (shown, all) => (dateQuery()
    ? `${all.toLocaleString('en-US')} of ${allData.length.toLocaleString('en-US')} sessions match`
    : `${shown.toLocaleString('en-US')} of ${all.toLocaleString('en-US')} sessions`),
});

// A search reaches the whole record: the period only slices backwards from today.
function renderTable(data, opts) {
  const query = dateQuery();
  record.render(query ? allData.filter(d => d.date.includes(query)) : data, opts);
}


// ── Start ──
fetchData();
