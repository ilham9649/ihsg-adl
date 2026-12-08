// ══════════════════════════════════════════════════════════════════
// Valuation — what the market costs.
// The backend does the valuing (scrapers/valuation.js): each company's P/E,
// P/BV and estimate of worth, and the IHSG priced as one company from them
// (indexValuation). This page lays them out and filters the company table.
// Every name and sector here comes from Yahoo, so all text is set as text.
// ══════════════════════════════════════════════════════════════════
import { getJson, setFreshness, setFreshnessError, debounce, longDate, sparkline } from './shared.js';
import { dataTable } from './table.js';

// Under half the sector's weight estimated, a sector's worth says more about
// the few companies we could estimate than about the sector.
const MIN_WORTH_COVER = 0.5;

let companies = [];

// ── Formatting ──
const pct = (v, dp = 1) => v == null ? '—' : (v >= 0 ? '+' : '−') + Math.abs(v * 100).toFixed(dp) + '%';
const share = (v, dp = 0) => v == null ? '—' : (v * 100).toFixed(dp) + '%';
const rupiah = v => v == null ? '—' : Math.round(v).toLocaleString('en-US');
const tone = v => v == null ? null : (v >= 0 ? 'td-positive' : 'td-negative');
// A multiple: 9.4×, 1.14× for a book multiple, 1,240× once past meaning a decimal.
const times = (v, dp = 1) => v == null ? '—' : (v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(dp)) + '×';
// "PT Semen Indonesia (Persero) Tbk" → "Semen Indonesia (Persero)", and
// "Perusahaan Perseroan (Persero) PT Telekomunikasi Indonesia Tbk" →
// "Telekomunikasi Indonesia": the legal form is on every name and pushes the
// figures off screen.
const shortName = n => (n || '—').replace(/^Perusahaan Perseroan \(Persero\)\s+/i, '')
  .replace(/^PT\.?\s+/i, '').replace(/,?\s+Tbk\.?$/i, '');
const $ = id => document.getElementById(id);

// ══════════════  THE INDEX  ══════════════
function renderIndex(ix, history) {
  $('hero-date').textContent = longDate(ix.date);
  $('price-date').textContent = longDate(ix.date);
  $('index-pe').textContent = times(ix.pe);
  $('index-pe-verdict').textContent = ix.pe != null ? `Rp${ix.pe.toFixed(1)} for each rupiah of a year's profit` : 'Its members lose more than they earn';
  $('index-close').textContent = ix.close?.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) ?? '—';
  $('index-yield').textContent = ix.pe > 0 ? (100 / ix.pe).toFixed(1) + '%' : '—';
  $('index-since').textContent = history.length > 1
    ? `${history.length} sessions from ${longDate(history[0][0])}`
    : `Since ${longDate(ix.date)}`;

  $('index-pb').textContent = times(ix.pb, 2);
  if (ix.pb != null) $('index-pb-note').textContent = `Rp${ix.pb.toFixed(2)} for each rupiah of net assets`;

  const worth = $('index-worth');
  worth.textContent = ix.worth != null ? ix.worth.toLocaleString('en-US') : '—';
  worth.className = 'tile-value ' + (ix.worthRatio >= 1 ? 'up' : 'down');
  if (ix.worth != null) {
    $('index-worth-note').textContent = `${pct(ix.worthRatio - 1)} on the close, from the ${share(ix.coverage.worth)} of the index we can estimate`;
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
  if (history.length > 1) {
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
    ['vs price', 'Worth ', 'Our estimate of what its companies are worth, against what they cost', true],
    ['Estimated', '', 'The share of the sector\'s weight the estimate of worth rests on', true],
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
    if (text === 'Estimated' || text === 'In IHSG') th.classList.add('not-phone');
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
    const worthTitle = covered ? null : `Our estimate covers only ${share(s.coverage.worth)} of this sector`;
    r.append(
      name, weight,
      cell(times(s.pe), null, s.pe == null ? 'Its companies lose more than they earn' : null),
      cell(times(s.pb, 2)),
      cell(covered ? pct(s.worthRatio - 1, 0) : '—', covered ? tone(s.worthRatio - 1) : null, worthTitle),
      cell(share(s.coverage.worth), 'not-phone'),
    );
    return r;
  };

  const body = table.createTBody();
  for (const s of ix.sectors) body.appendChild(row(s, false));
  table.createTFoot().appendChild(row({ ...ix, weight: 1 }, true));
}

// ══════════════  THE COMPANIES  ══════════════
const describeWorth = d => {
  if (d.fairValue == null) return 'No estimate: it loses money, has no free cash flow, or too little on file';
  const how = d.model === 'dcf'
    ? `Cash-flow estimate, growing ${(d.growth * 100).toFixed(1)}% a year for five years`
    : `Excess-return estimate for a bank or insurer, return on equity ${(d.roe * 100).toFixed(1)}%`;
  return d.fairValue <= 0 ? `${how}. Debt outweighs what the business is expected to make` : how;
};
const sectorNote = (d, key, label) => {
  const m = d.sectorMedian?.[key];
  return m ? `${d.sector} median ${label} ${times(m, key === 'pb' ? 2 : 1)}` : 'Too few companies in its sector for a median';
};

const COLS = [
  { key: 'ticker', head: 'Code', desc: 'IDX ticker', get: d => d.ticker, num: false,
    title: d => [d.name, d.asOf && `accounts to ${d.asOf}`].filter(Boolean).join(' · ') },
  { key: 'name', head: 'Company', desc: 'Registered name', get: d => shortName(d.name), title: d => d.name || '', num: false, wide: true, phone: false },
  { key: 'sector', head: 'Sector', desc: 'Yahoo Finance sector', get: d => d.sector || '—', num: false, phone: false },
  { key: 'weight', head: 'In IHSG', desc: 'Share of the IHSG at the close; blank if it is not in the index', get: d => d.weight == null ? '—' : d.weight.toFixed(2) + '%', phone: false },
  { key: 'price', head: 'Price', desc: 'Latest close, rupiah', get: d => rupiah(d.price) },
  // A loss has no P/E (pe is null), so it sorts with the blanks, last either
  // way: sorting for the cheapest earnings must not open on loss-makers.
  { key: 'pe', head: 'P/E', desc: 'Price over a year\'s earnings per share', get: d => d.eps < 0 ? 'loss' : times(d.pe),
    cls: d => (d.eps < 0 ? 'td-faint' : null), title: d => sectorNote(d, 'pe', 'P/E') },
  { key: 'pb', head: 'P/BV', desc: 'Price over book value per share', get: d => d.bvps < 0 ? 'neg. book' : times(d.pb, 2),
    cls: d => (d.bvps < 0 ? 'td-faint' : null), title: d => sectorNote(d, 'pb', 'P/BV') },
  // On a phone the gap says it; the rupiah figure stays on wider screens.
  { key: 'fairValue', head: 'Worth', desc: 'Our estimate of worth per share, rupiah', get: d => d.fairValue == null ? '—' : d.fairValue <= 0 ? 'nil' : rupiah(d.fairValue),
    title: describeWorth, phone: false },
  // Worth floored at nil, as in the index: a shareholder can lose the price, no more.
  { key: 'upside', head: 'vs price', desc: 'How far the estimate sits above (+) or below (−) the price', get: d => pct(d.gap),
    cls: d => tone(d.gap), title: describeWorth, sortValue: d => d.gap },
];

const table = dataTable({
  table: $('data-table'), cols: COLS, sort: { key: 'weight', dir: -1 },
  count: $('row-count'), more: $('row-more'), noun: ['company', 'companies'],
});

function applyFilters() {
  const sector = $('sector-select').value;
  const query = $('search-input').value.trim().toLowerCase();
  const matches = r => (!sector || r.sector === sector)
    && (!query || r.ticker.toLowerCase().includes(query) || (r.name || '').toLowerCase().includes(query));
  table.render(companies.filter(matches), { reset: true });
  for (const b of document.querySelectorAll('.sector-pick')) b.setAttribute('aria-pressed', String(b.dataset.sector === sector));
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
  return [...byCode.values()].map(r => ({
    ...r,
    weight: weights[r.ticker] ?? null,
    sectorMedian: medians[r.sector] || null,
    gap: r.fairValue == null || !(r.price > 0) ? null : Math.max(0, r.fairValue) / r.price - 1,
  }));
}

function fillSectorSelect() {
  const select = $('sector-select');
  const names = [...new Set(companies.map(c => c.sector).filter(Boolean))].sort();
  for (const n of names) {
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
    $('company-count').textContent = companies.length.toLocaleString('en-US');
    $('valued-count').textContent = payload.data.length.toLocaleString('en-US');
    // Valuations move when companies file, but the job runs nightly: a stamp
    // over a few days old means it has stopped.
    setFreshness(payload.updatedAt ? payload.updatedAt.slice(0, 10) : null, { label: 'Valued' });
    if (ix) renderIndex(ix, payload.indexHistory || []);
    else {
      $('price-date').textContent = payload.updatedAt ? longDate(payload.updatedAt.slice(0, 10)) : '—';
      showEmpty('The index figures arrive with the next nightly valuation run.');
      $('sector-table').closest('.figure').hidden = true;
    }
    fillSectorSelect();
    applyFilters();
  } catch (err) {
    console.error('Failed to load valuations:', err);
    setFreshnessError(err.message);
    showEmpty('Could not load the valuation record.');
  }
}

$('sector-select').addEventListener('change', applyFilters);
$('search-input').addEventListener('input', debounce(applyFilters, 150));

load();
