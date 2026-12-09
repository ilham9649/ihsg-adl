// ══════════════════════════════════════════════════════════════════
// Valuation — what the market costs.
// The backend does the valuing (scrapers/valuation.js): each company's P/E,
// P/BV and estimate of worth, and the IHSG priced as one company from them
// (indexValuation). This page lays them out: the index and its sectors, then
// every company on one scale against the index (explorer.js), with a card for the one
// picked and the whole record as a folded table.
// Every name and sector here comes from Yahoo, so all text is set as text.
// ══════════════════════════════════════════════════════════════════
import { getJson, setFreshness, setFreshnessError, debounce, sparkline } from './shared.js';
import { dateText, pctOf, whole, times } from './format.js';
import { dataTable } from './table.js';
import { mount, METRICS } from './explorer.js';

// Under half the sector's weight estimated, a sector's worth says more about
// the few companies we could estimate than about the sector.
const MIN_WORTH_COVER = 0.5;

let companies = [];

// ── Formatting ──
const share = (v, dp = 0) => v == null ? '—' : (v * 100).toFixed(dp) + '%';
const tone = v => v == null ? null : (v >= 0 ? 'td-positive' : 'td-negative');
const yieldOf = (v, dp = 1) => v == null ? '—' : (v * 100).toFixed(dp) + '%';
// "PT Semen Indonesia (Persero) Tbk" → "Semen Indonesia (Persero)", and
// "Perusahaan Perseroan (Persero) PT Telekomunikasi Indonesia Tbk" →
// "Telekomunikasi Indonesia": the legal form is on every name and pushes the
// figures off screen.
const shortName = n => (n || '—').replace(/^Perusahaan Perseroan \(Persero\)\s+/i, '')
  .replace(/^PT\.?\s+/i, '').replace(/,?\s+Tbk\.?$/i, '');
const $ = id => document.getElementById(id);

// ══════════════  THE INDEX  ══════════════
function renderIndex(ix, history) {
  $('hero-date').textContent = dateText(ix.date);
  $('price-date').textContent = dateText(ix.date);
  $('index-pe').textContent = times(ix.pe);
  $('index-pe-verdict').textContent = ix.pe != null ? `Rp${ix.pe.toFixed(1)} for each rupiah of a year's profit` : 'Its members lose more than they earn';
  $('index-close').textContent = ix.close?.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) ?? '—';
  $('index-yield').textContent = ix.pe > 0 ? (100 / ix.pe).toFixed(1) + '%' : '—';
  // Absent on a reading written before dividends were read.
  $('index-dy').textContent = yieldOf(ix.dividendYield);
  $('index-since').textContent = history.length > 1
    ? `${history.length} sessions from ${dateText(history[0][0])}`
    : `Since ${dateText(ix.date)}`;

  $('index-pb').textContent = times(ix.pb, 2);
  if (ix.pb != null) $('index-pb-note').textContent = `Rp${ix.pb.toFixed(2)} for each rupiah of net assets`;

  const worth = $('index-worth');
  worth.textContent = ix.worth != null ? ix.worth.toLocaleString('en-US') : '—';
  worth.className = 'tile-value ' + (ix.worthRatio >= 1 ? 'up' : 'down');
  if (ix.worth != null) {
    $('index-worth-note').textContent = `${pctOf(ix.worthRatio - 1)} on the close, from the ${share(ix.coverage.worth)} of the index with a DCF value`;
  }
  $('index-below').textContent = share(ix.belowWorth);
  $('index-loss').textContent = share(ix.lossShare, 1);

  // Cheapest and dearest among sectors big enough to matter to the index.
  const priced = ix.sectors.filter(s => s.pe != null && s.weight >= 0.01).sort((a, b) => a.pe - b.pe);
  const ends = [['sector-cheap', priced[0]], ['sector-dear', priced[priced.length - 1]]];
  for (const [id, s] of ends) {
    if (!s) continue;
    $(id).textContent = s.sector;
    $(id + '-note').textContent = `${times(s.pe)} earnings · ${share(s.weight, 1)} of the index`;
  }

  // History, once there is any: [date, close, pe, pb, worthRatio], oldest first.
  // Two or three sessions draw a stray diagonal stroke, not a trend.
  if (history.length >= 5) {
    const recent = history.slice(-120);
    // Dearer or cheaper is neither good nor bad: the multiple's line is ink.
    // Worth over price is green above 1, where the estimate exceeds the price.
    sparkline($('spark-pb'), recent.map(h => h[3]), { color: '#4a443c' });
    sparkline($('spark-worth'), recent.map(h => h[4]), { ref: 1 });
  }
  renderSectors(ix);
}

// One row per sector, then the index itself as the total line. The sector's
// name is a button: it filters the company table to that sector.
function renderSectors(ix) {
  const table = $('sector-table');
  const head = table.createTHead();
  const tr = head.insertRow();
  // [heading, the part a phone drops, tooltip, numeric]
  const cols = [
    ['Sector', '', 'Yahoo Finance sector', false],
    ['In IHSG', '', 'The sector\'s weight in the IHSG at the close', false],
    ['P/E', '', 'The sector\'s market value over its earnings', true],
    ['P/BV', '', 'The sector\'s market value over its book value', true],
    ['Yield', '', 'Dividends paid over a year, on the sector\'s price', true],
    ['vs price', 'DCF ', 'The discounted cash flow value of its companies, against what they cost', true],
    ['Valued', '', 'The share of the sector\'s weight its DCF value rests on', true],
  ];
  for (const [text, wide, desc, num] of cols) {
    const th = document.createElement('th');
    th.scope = 'col';
    if (wide) {
      const span = document.createElement('span');
      span.className = 'not-phone';
      span.textContent = wide;
      th.appendChild(span);
    }
    th.append(text);
    th.title = desc;
    if (num) th.classList.add('num');
    if (text === 'Valued' || text === 'In IHSG' || text === 'Yield') th.classList.add('not-phone');
    tr.appendChild(th);
  }

  const row = (s, isTotal) => {
    const r = document.createElement('tr');
    const name = document.createElement('td');
    if (isTotal) {
      name.textContent = 'IHSG';
    } else {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sector-pick';
      btn.textContent = s.sector;
      btn.dataset.sector = s.sector;
      btn.addEventListener('click', () => pickSector(s.sector, true));
      // On a phone the weight rides under the name instead of in its own column.
      const sub = document.createElement('span');
      sub.className = 'sector-sub';
      sub.textContent = `${share(s.weight, 1)} of the index`;
      btn.appendChild(sub);
      name.appendChild(btn);
    }
    // The bar and its figure share a box inside the cell: a flex cell would
    // stop being a table cell and lose the row's line.
    const weight = document.createElement('td');
    weight.className = 'not-phone';
    const box = document.createElement('span');
    box.className = 'weight-cell';
    const bar = document.createElement('span');
    bar.className = 'weight-bar';
    bar.style.setProperty('--w', (s.weight * 100).toFixed(1) + '%');
    const label = document.createElement('span');
    label.textContent = share(s.weight, 1);
    box.append(bar, label);
    weight.appendChild(box);

    const cell = (text, cls, title) => {
      const td = document.createElement('td');
      td.className = 'num' + (cls ? ' ' + cls : '');
      td.textContent = text;
      if (title) td.title = title;
      return td;
    };
    const covered = s.coverage.worth >= MIN_WORTH_COVER && s.worthRatio != null;
    const worthTitle = covered ? null : `The DCF covers only ${share(s.coverage.worth)} of this sector`;
    r.append(
      name, weight,
      cell(times(s.pe), null, s.pe == null ? 'Its companies lose more than they earn' : null),
      cell(times(s.pb, 2)),
      cell(yieldOf(s.dividendYield), 'not-phone'),
      cell(covered ? pctOf(s.worthRatio - 1, 0) : '—', covered ? tone(s.worthRatio - 1) : null, worthTitle),
      cell(share(s.coverage.worth), 'not-phone'),
    );
    return r;
  };

  const body = table.createTBody();
  for (const s of ix.sectors) body.appendChild(row(s, false));
  table.createTFoot().appendChild(row({ ...ix, weight: 1 }, true));
}

// ══════════════  THE COMPANIES  ══════════════
let metric = 'pe';
let indexFigures = null;  // the IHSG's own P/E, P/BV and yield: the chart's line
let universe = 'index';   // IHSG members, or 'all': the whole listing
// A DCF value past three times the price is usually a data problem (a share split
// Yahoo hasn't adjusted, a one-off) before it is a bargain: flagged, not ranked.
const CHECK_GAP = 2;
const isCheck = d => d.gap != null && d.gap > CHECK_GAP;

// How a figure sits against its sector's median, in words.
function versus(v, m, kind) {
  if (v == null || !(v > 0) || !m) return null;
  const r = v / m - 1, n = Math.round(Math.abs(r) * 100);
  const median = kind === 'yield' ? yieldOf(m) : times(m, kind === 'pb' ? 2 : 1);
  if (n === 0) return `at its sector's median, ${median}`;
  // Past double, a multiple reads better than a percentage ("6.1 times", not "508% more").
  const big = r >= 1 ? `${(r + 1).toFixed(1)} times` : null;
  if (kind === 'yield') return big ? `pays ${big} its sector's median payer, ${median}` : `pays ${n}% ${r > 0 ? 'more' : 'less'} than its sector's median payer, ${median}`;
  return big ? `${big} its sector's median, ${median}` : `${n}% ${r > 0 ? 'above' : 'below'} its sector's median, ${median}`;
}

function worthLine(d) {
  if (d.fairValue == null) return { value: 'no DCF', note: 'It loses money, has no free cash flow, or too little on file.' };
  const how = d.model === 'dcf'
    ? `free cash flow growing ${(d.growth * 100).toFixed(1)}% a year`
    : `excess-return model for a bank or insurer, ROE ${(d.roe * 100).toFixed(1)}%`;
  if (d.fairValue <= 0) return { value: 'no value', note: `On ${how}, it comes to less than it owes.` };
  const n = Math.round(Math.abs(d.gap) * 100);
  const vs = d.gap >= 1 ? `${(d.gap + 1).toFixed(1)} times its price` : `${n}% ${d.gap >= 0 ? 'above' : 'below'} its price`;
  return { value: whole(d.fairValue), note: `${vs} · ${how}` };
}

// The card for the company picked: its four figures, each against its sector.
function renderCard(d) {
  const card = $('company-card');
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  if (!d) { card.replaceChildren(el('p', 'cc-empty', 'Pick a company in the chart, or search for one above.')); return; }
  const head = el('div', 'cc-head');
  head.append(el('p', 'cc-code', d.ticker), el('h3', 'cc-name', shortName(d.name)));
  const meta = el('p', 'cc-meta', [d.sector, d.weight != null ? `${d.weight.toFixed(2)}% of the IHSG` : 'not in the IHSG', `Rp${whole(d.price)}`].filter(Boolean).join(' · '));
  const figs = el('dl', 'cc-figs');
  const worth = worthLine(d);
  const lines = [
    ['pe', 'P/E', d.eps < 0 ? 'loss' : times(d.pe), d.eps < 0 ? 'It lost money over the year.' : versus(d.pe, d.med?.pe, 'pe')],
    ['pb', 'P/BV', d.bvps < 0 ? 'negative' : times(d.pb, 2), d.bvps < 0 ? 'It owes more than it owns.' : versus(d.pb, d.med?.pb, 'pb')],
    ['dy', 'Dividend yield', d.dy == null ? '—' : d.dy === 0 ? 'none' : yieldOf(d.dy), d.dy === 0 ? 'Paid nothing over the year.' : versus(d.dy, d.med?.dy, 'yield')],
    ['worth', 'DCF value', worth.value, worth.note],
  ];
  for (const [key, label, value, note] of lines) {
    const row = el('div', key === metric ? 'on' : null);
    const dd = el('dd');
    dd.append(el('b', null, value));
    if (note) dd.append(el('span', null, note));
    row.append(el('dt', null, label), dd);
    figs.appendChild(row);
  }
  const flags = [];
  if (isCheck(d)) flags.push('A DCF value over three times the price is usually a data problem, an unadjusted share split or a one-off, before it is a bargain.');
  if (d.pe > 0 && d.pe < 4) flags.push('A P/E this low often comes from a one-off gain. Check the accounts.');
  if (d.dy > 0.15) flags.push('A yield this high is often a one-off: a special dividend, or two payments landing in one year. Check the dividend history.');
  card.replaceChildren(head, meta, figs, ...flags.map(f => el('p', 'cc-flag', f)), el('p', 'cc-asof', d.asOf ? `Accounts to ${dateText(d.asOf)}` : ''));
}

// One line above the chart for the dot under the pointer (or the one picked).
function renderReadout(d) {
  const out = $('bx-readout');
  if (!d) { out.textContent = 'Hover or tap a dot to read its company.'; return; }
  const m = METRICS[metric];
  const fig = {
    pe: () => (d.eps < 0 ? 'losing money' : `P/E ${times(d.pe)}${d.med?.pe ? `, sector ${times(d.med.pe)}` : ''}`),
    pb: () => `P/BV ${times(d.pb, 2)}${d.med?.pb ? `, sector ${times(d.med.pb, 2)}` : ''}`,
    dy: () => (d.dy === 0 ? 'pays nothing' : `yield ${yieldOf(d.dy)}${d.med?.dy ? `, sector ${yieldOf(d.med.dy)}` : ''}`),
    worth: () => (d.fairValue == null ? 'no DCF value' : d.fairValue <= 0 ? 'no value on its DCF' : `DCF Rp${whole(d.fairValue)} against Rp${whole(d.price)}`),
  }[metric]();
  const b = document.createElement('b');
  b.textContent = d.ticker;
  out.replaceChildren(b, ` ${shortName(d.name)} · ${fig}`);
  out.title = m.caption;
}

let picked = null;
const explorer = mount($('bx-svg'), {
  onSelect: d => { picked = d; renderCard(d); renderReadout(d); },
  onHover: d => renderReadout(d || picked),
});

// ── The whole record, folded away ──
const COLS = [
  { key: 'ticker', head: 'Code', desc: 'IDX ticker', get: d => d.ticker, num: false,
    title: d => [d.name, d.asOf && `accounts to ${d.asOf}`].filter(Boolean).join(' · ') },
  { key: 'name', head: 'Company', desc: 'Registered name', get: d => shortName(d.name), title: d => d.name || '', num: false, wide: true, phone: false },
  { key: 'sector', head: 'Sector', desc: 'Yahoo Finance sector', get: d => d.sector || '—', num: false, phone: false },
  { key: 'weight', head: 'In IHSG', desc: 'Share of the IHSG at the close; blank if it is not in the index', get: d => d.weight == null ? '—' : d.weight.toFixed(2) + '%', phone: false },
  { key: 'price', head: 'Price', desc: 'Latest close, rupiah', get: d => whole(d.price) },
  // A loss has no P/E (pe is null), so it sorts with the blanks, last either way.
  { key: 'pe', head: 'P/E', desc: 'Price over a year\'s earnings per share', get: d => d.eps < 0 ? 'loss' : times(d.pe),
    cls: d => (d.eps < 0 ? 'td-faint' : null), title: d => versus(d.pe, d.med?.pe, 'pe') || '' },
  { key: 'pb', head: 'P/BV', desc: 'Price over book value per share', get: d => d.bvps < 0 ? 'neg. book' : times(d.pb, 2),
    cls: d => (d.bvps < 0 ? 'td-faint' : null), title: d => versus(d.pb, d.med?.pb, 'pb') || '' },
  { key: 'dy', head: 'Yield', desc: 'Dividends paid over a year, on today\'s price', get: d => yieldOf(d.dy),
    title: d => versus(d.dy, d.med?.dy, 'yield') || '', phone: false },
  { key: 'fairValue', head: 'DCF', desc: 'Discounted cash flow value per share, rupiah', get: d => d.fairValue == null ? '—' : worthLine(d).value,
    cls: d => (d.fairValue != null && d.fairValue <= 0 ? 'td-faint' : null), title: d => worthLine(d).note, phone: false },
  { key: 'upside', head: 'vs price', desc: 'How far the DCF value sits above (+) or below (−) the price', get: d => isCheck(d) ? 'check' : d.fairValue != null && d.fairValue <= 0 ? '—' : pctOf(d.gap),
    cls: d => (isCheck(d) ? 'td-faint' : tone(d.gap)), title: d => worthLine(d).note, sortValue: d => (isCheck(d) ? null : d.gap) },
];

const table = dataTable({
  table: $('data-table'), cols: COLS, sort: { key: 'weight', dir: -1 },
  count: $('row-count'), more: $('row-more'), noun: ['company', 'companies'],
});

// ── The screen: a lowest and a highest the reader types for each figure,
// either or both. A company without the figure fails that line (a
// loss-maker has no P/E); one that pays nothing has a yield of 0. Inputs are
// in the figure's own units, yield and DCF in percent (`scale`). `chart`
// turns a figure into the chart's x for this measure, and `flips` says it
// runs the other way (the DCF scale is price over DCF value). ──
const SCREENS = {
  pe: { value: c => (c.pe > 0 ? c.pe : null), scale: 1 },
  pb: { value: c => (c.pb > 0 ? c.pb : null), scale: 1 },
  dy: { value: c => c.dy ?? null, scale: 100 },
  worth: { value: c => (c.fairValue != null ? c.gap : null), scale: 100, chart: g => (g > -1 ? 1 / (1 + g) : null), flips: true },
};
const screenEls = Object.fromEntries(Object.keys(SCREENS).map(k => [k, [$(`screen-${k}-min`), $(`screen-${k}-max`)]]));
const typed = el => (el.value.trim() === '' || !Number.isFinite(el.valueAsNumber) ? null : el.valueAsNumber);
// [key, lo, hi] for every figure with a bound, in the figure's own units.
const screen = () => Object.entries(screenEls).map(([k, [a, b]]) => {
  const s = SCREENS[k].scale;
  const lo = typed(a), hi = typed(b);
  return [k, lo == null ? null : lo / s, hi == null ? null : hi / s];
}).filter(([, lo, hi]) => lo != null || hi != null);
const within = (v, lo, hi) => v != null && (lo == null || v >= lo) && (hi == null || v <= hi);
// The bounds on the measure the chart shows, as the side of its scale each
// leaves out.
function shade(limits) {
  const own = limits.find(([k]) => k === metric);
  if (!own) return null;
  const { chart = v => v, flips } = SCREENS[metric];
  let [, lo, hi] = own;
  lo = lo == null ? null : chart(lo);
  hi = hi == null ? null : chart(hi);
  return flips ? { lo: hi, hi: lo } : { lo, hi };
}

let sectorOrder = [];
function applyFilters() {
  const sector = $('sector-select').value;
  const query = $('search-input').value.trim().toLowerCase();
  const all = universe === 'all';
  const limits = screen();
  const found = r => !query || r.ticker.toLowerCase().includes(query) || (r.name || '').toLowerCase().includes(query);
  const passes = r => limits.every(([k, lo, hi]) => within(SCREENS[k].value(r), lo, hi));
  // The table lists what the chart shows: members (or the whole listing),
  // the sector picked, the screen; a search reaches past the index.
  const inView = r => (all || r.weight != null || (query && found(r))) && (!sector || r.sector === sector);
  table.render(companies.filter(r => inView(r) && found(r) && passes(r)), { reset: true });
  explorer.draw(companies, {
    metric, index: indexFigures, sector, query, all,
    pass: limits.length ? passes : null,
    range: shade(limits),
  });
  // How many pass, out of the companies in view.
  const pool = companies.filter(r => (all || r.weight != null) && (!sector || r.sector === sector));
  const n = pool.filter(passes).length;
  const where = sector ? ` in ${sector}` : '';
  const noun = all ? 'listed companies' : 'IHSG members';
  $('screen-count').textContent = limits.length ? `${n} of ${pool.length} ${noun}${where} pass`
    : sector ? `${pool.length} ${noun}${where}` : '';
  $('screen-clear').hidden = !limits.length && !sector;
  for (const b of document.querySelectorAll('.sector-pick')) b.setAttribute('aria-pressed', String(b.dataset.sector === sector));
  // A ticker typed in full picks its company.
  const exact = query && companies.find(c => c.ticker.toLowerCase() === query && (!sector || c.sector === sector));
  if (exact) explorer.select(exact.ticker);
}

function setMetric(key) {
  metric = key;
  for (const b of document.querySelectorAll('#metric button')) b.setAttribute('aria-pressed', String(b.dataset.metric === key));
  $('metric-caption').textContent = METRICS[key].caption;
  applyFilters();
  renderCard(picked);
  renderReadout(picked);
}

function pickSector(sector, scroll) {
  const select = $('sector-select');
  select.value = select.value === sector ? '' : sector;
  applyFilters();
  if (scroll && select.value) $('companies-title').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}

// One row per company with any figure: the per-share figures (wider: a
// loss-maker still has a book) joined to the estimates of worth.
function joinCompanies(payload, weights) {
  const medians = payload.multiples?.sectors || {};
  const byCode = new Map();
  for (const m of payload.multiples?.rows || []) byCode.set(m.ticker, { ...m });
  for (const v of payload.data || []) byCode.set(v.ticker, { ...byCode.get(v.ticker), ...v });
  return [...byCode.values()].filter(r => r.sector).map(r => ({
    ...r,
    weight: weights[r.ticker] ?? null,
    med: medians[r.sector] || null,
    gap: r.fairValue == null || !(r.price > 0) ? null : Math.max(0, r.fairValue) / r.price - 1,
  }));
}

function fillSectorSelect() {
  const select = $('sector-select');
  for (const n of [...sectorOrder].sort()) {
    const o = document.createElement('option');
    o.value = n;
    o.textContent = n;
    select.appendChild(o);
  }
}

function showEmpty(message) {
  $('index-pe-verdict').textContent = message;
}

async function load() {
  try {
    const payload = await getJson('/api/valuation');
    if (!payload.success || !payload.data?.length) { setFreshness(null); showEmpty('No valuations on record yet.'); return; }
    const ix = payload.index;
    companies = joinCompanies(payload, ix?.weights || {});
    // Sectors in the index's order (heaviest first), then any it lacks.
    const named = [...new Set(companies.map(c => c.sector))];
    sectorOrder = [...(ix?.sectors || []).map(s => s.sector).filter(s => named.includes(s)), ...named.filter(s => !ix?.sectors?.some(x => x.sector === s)).sort()];
    $('company-count').textContent = companies.length.toLocaleString('en-US');
    $('valued-count').textContent = payload.data.length.toLocaleString('en-US');
    // Valuations move when companies file, but the job runs nightly: a stamp
    // over a few days old means it has stopped.
    setFreshness(payload.updatedAt ? payload.updatedAt.slice(0, 10) : null, { label: 'Valued' });
    indexFigures = ix ? { pe: ix.pe, pb: ix.pb, dividendYield: ix.dividendYield } : null;
    if (ix) renderIndex(ix, payload.indexHistory || []);
    else {
      $('price-date').textContent = payload.updatedAt ? dateText(payload.updatedAt.slice(0, 10)) : '—';
      showEmpty('The index figures arrive with the next nightly valuation run.');
      $('sector-table').closest('.figure').hidden = true;
    }
    // Dividend yields arrive with the first valuation run that reads them.
    const dyButton = document.querySelector('#metric [data-metric="dy"]');
    dyButton.disabled = !companies.some(c => c.dy != null);
    if (dyButton.disabled) dyButton.title = 'Arrives with the next nightly valuation run';
    fillSectorSelect();
    applyFilters();
    // Open on the index's heaviest member, so the card shows what it holds.
    const first = companies.filter(c => c.weight != null).sort((a, b) => b.weight - a.weight)[0] || companies[0];
    if (first) explorer.select(first.ticker);
  } catch (err) {
    console.error('Failed to load valuations:', err);
    setFreshnessError(err.message);
    showEmpty('Could not load the valuation record.');
  }
}

for (const b of document.querySelectorAll('#metric button')) b.addEventListener('click', () => { if (!b.disabled) setMetric(b.dataset.metric); });
for (const b of document.querySelectorAll('#universe button')) b.addEventListener('click', () => {
  universe = b.dataset.universe;
  for (const o of document.querySelectorAll('#universe button')) o.setAttribute('aria-pressed', String(o === b));
  applyFilters();
});
$('sector-select').addEventListener('change', applyFilters);
const typedFilters = debounce(applyFilters, 250);
for (const el of Object.values(screenEls).flat()) el.addEventListener('input', typedFilters);
$('screen-clear').addEventListener('click', () => {
  for (const el of Object.values(screenEls).flat()) el.value = '';
  $('sector-select').value = '';
  applyFilters();
});
$('search-input').addEventListener('input', debounce(applyFilters, 150));

load();
