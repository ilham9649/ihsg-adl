// ──────────────────────────────────────────────
// Ownership — KSEI's monthly register of shareholders above 1%.
// The data is built at deploy time by jobs/ownership/build.py and served as a
// static file; this page compares the latest register with the one before it.
// ──────────────────────────────────────────────
import { getJson, setFreshness, setFreshnessError, longDate, debounce } from './shared.js';
import { dataTable } from './table.js';

const $ = id => document.getElementById(id);
const DATA = '/data/ownership.json';

let stocks = [];     // [{ code, name, rows, held, foreign, top, heldPrev }]
let byCode = new Map();
let moves = [];      // every row whose stake changed
let move = 'all';

// ── Formatting ──
const pct = bps => bps == null ? '<1%' : (bps / 100).toFixed(2) + '%';
const pp = d => d == null ? '—' : (d > 0 ? '+' : d < 0 ? '−' : '±') + Math.abs(d / 100).toFixed(2) + ' pp';
const tone = d => d == null || d === 0 ? null : d > 0 ? 'td-positive' : 'td-negative';
const shares = n => n == null ? '—' : n.toLocaleString('en-US');
const compact = n => {
  if (n == null) return '—';
  const a = Math.abs(n), sign = n > 0 ? '+' : n < 0 ? '−' : '';
  if (a >= 1e9) return sign + (a / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return sign + (a / 1e6).toFixed(1) + 'M';
  if (a >= 1e3) return sign + (a / 1e3).toFixed(0) + 'K';
  return sign + a;
};
const LOC = { L: 'Local', F: 'Foreign', '': '—' };
const titleCase = s => s ? s.toLowerCase().replace(/\b\w/g, c => c.toUpperCase()) : '—';

// What happened to one stake between the two registers.
function kind(r) {
  if (r.bpsPrev == null) return 'new';
  if (r.bpsNow == null) return 'gone';
  if (r.sharesNow > r.sharesPrev) return 'bought';
  if (r.sharesNow < r.sharesPrev) return 'sold';
  return r.bpsNow !== r.bpsPrev ? 'base' : 'same';
}
const KIND_LABEL = { new: 'New above 1%', gone: 'Fell below 1%', bought: 'Bought', sold: 'Sold', base: 'Share base', same: 'Unchanged' };

// ── Load ──
function unpack(payload) {
  const { stocks: S, holders: H, types: T, rows: R } = payload;
  const list = S.map(([code, name]) => ({ code, name, rows: [] }));
  for (const [s, h, t, loc, sharesNow, bpsNow, sharesPrev, bpsPrev] of R) {
    const st = list[s];
    const r = { stock: st, code: st.code, holderId: h, holder: H[h], type: T[t], loc, sharesNow, bpsNow, sharesPrev, bpsPrev };
    r.kind = kind(r);
    r.delta = (bpsNow ?? 0) - (bpsPrev ?? 0);
    r.dShares = (sharesNow ?? 0) - (sharesPrev ?? 0);
    st.rows.push(r);
  }
  for (const st of list) {
    const live = st.rows.filter(r => r.bpsNow != null);
    st.count = live.length;
    st.held = live.reduce((a, r) => a + r.bpsNow, 0);
    st.heldPrev = st.rows.filter(r => r.bpsPrev != null).reduce((a, r) => a + r.bpsPrev, 0);
    st.heldChange = payload.prevAsOf ? st.held - st.heldPrev : null;
    st.foreign = live.filter(r => r.loc === 'F').reduce((a, r) => a + r.bpsNow, 0);
    st.top = live.reduce((best, r) => !best || r.bpsNow > best.bpsNow ? r : best, null);
    st.changes = st.rows.filter(r => r.kind !== 'same').length;
  }
  return list.filter(st => st.count > 0 || st.rows.length);
}

// ── Headline ──
function renderLede(payload) {
  const live = stocks.filter(s => s.count > 0);
  const held = live.map(s => s.held).sort((a, b) => a - b);
  const median = held[Math.floor(held.length / 2)];
  $('as-of').textContent = longDate(payload.asOf);
  $('held-median').textContent = (median / 100).toFixed(1) + '%';
  const over = live.filter(s => s.held >= 8000).length;
  $('held-verdict').textContent = `${over} of ${live.length} stocks are 80% or more in the hands of holders above 1%`;
  $('meta-now').textContent = longDate(payload.asOf);
  $('meta-prev').textContent = payload.prevAsOf ? longDate(payload.prevAsOf) : 'none yet';

  const all = stocks.flatMap(s => s.rows);
  const n = k => all.filter(r => r.kind === k).length.toLocaleString('en-US');
  $('n-stocks').textContent = live.length.toLocaleString('en-US');
  $('n-lines').textContent = all.filter(r => r.bpsNow != null).length.toLocaleString('en-US');
  $('n-bought').textContent = n('bought');
  $('n-sold').textContent = n('sold');
  $('n-new').textContent = n('new');
  $('n-gone').textContent = n('gone');
  // Shares, not percentages, so a big company counts for more than a small one.
  const liveRows = all.filter(r => r.sharesNow != null && r.loc);
  const total = liveRows.reduce((a, r) => a + r.sharesNow, 0);
  const foreign = liveRows.filter(r => r.loc === 'F').reduce((a, r) => a + r.sharesNow, 0);
  $('foreign-share').textContent = total ? (foreign / total * 100).toFixed(1) + '%' : '—';
  if (payload.source?.registerUrl) $('register-link').href = payload.source.registerUrl;
}

// ── Fig. I: moves ──
const moveTable = dataTable({
  table: $('move-table'),
  sort: { key: 'size', dir: -1 },
  cols: [
    { key: 'code', head: 'Code', desc: 'IDX ticker — click a row to open its register', get: r => r.code, num: false },
    { key: 'holder', head: 'Holder', desc: 'Shareholder, as KSEI files the name', get: r => r.holder, num: false, wide: true },
    { key: 'kind', head: 'Move', desc: 'Bought or sold: shares held went up or down. Share base: same shares, but the company\'s share count changed', get: r => KIND_LABEL[r.kind], num: false,
      cls: r => r.kind === 'bought' || r.kind === 'new' ? 'td-positive' : r.kind === 'sold' || r.kind === 'gone' ? 'td-negative' : null },
    { key: 'loc', head: 'L/F', desc: 'Local or foreign holder, per KSEI', get: r => LOC[r.loc], num: false, phone: false },
    { key: 'bpsPrev', head: 'Before', desc: 'Stake on the earlier register', get: r => pct(r.bpsPrev), sortValue: r => r.bpsPrev ?? 0 },
    { key: 'bpsNow', head: 'Now', desc: 'Stake on the latest register', get: r => pct(r.bpsNow), sortValue: r => r.bpsNow ?? 0 },
    { key: 'size', head: 'Change', desc: 'Change in the stake, percentage points. For a holder crossing 1% either way, measured against zero', get: r => pp(r.delta), cls: r => tone(r.delta), sortValue: r => Math.abs(r.delta) },
    { key: 'dShares', head: 'Shares', desc: 'Change in shares held', get: r => compact(r.dShares), cls: r => tone(r.dShares), phone: false, sortValue: r => Math.abs(r.dShares) },
  ],
  count: $('move-count'), more: $('move-more'), noun: ['move', 'moves'],
});

function renderMoves() {
  moveTable.render(move === 'all' ? moves : moves.filter(r => r.kind === move), { reset: true });
}

// ── Fig. II: one stock ──
const stockTable = dataTable({
  table: $('stock-table'),
  sort: { key: 'bpsNow', dir: -1 },
  cols: [
    { key: 'holder', head: 'Holder', desc: 'Shareholder, as KSEI files the name', get: r => r.holder, num: false, wide: true },
    { key: 'type', head: 'Type', desc: 'Investor type, per KSEI', get: r => titleCase(r.type), num: false, phone: false },
    { key: 'loc', head: 'L/F', desc: 'Local or foreign holder, per KSEI', get: r => LOC[r.loc], num: false },
    { key: 'sharesNow', head: 'Shares', desc: 'Shares held on the latest register', get: r => shares(r.sharesNow), phone: false, sortValue: r => r.sharesNow ?? 0 },
    { key: 'bpsNow', head: 'Stake', desc: 'Share of the company on the latest register', get: r => pct(r.bpsNow), sortValue: r => r.bpsNow ?? 0 },
    { key: 'size', head: 'Change', desc: 'Change since the earlier register, percentage points', get: r => r.kind === 'same' ? '—' : pp(r.delta), cls: r => tone(r.delta), sortValue: r => r.delta },
    { key: 'kind', head: 'Move', desc: 'What happened to the stake since the earlier register', get: r => r.kind === 'same' ? '' : KIND_LABEL[r.kind], num: false, phone: false },
  ],
  pageSize: Infinity, noun: ['holder', 'holders'],
});

let currentCode = null;
function showStock(code, { scroll = false } = {}) {
  const st = byCode.get(code);
  if (!st) return;
  currentCode = code;
  $('stock-input').value = code;
  history.replaceState(null, '', '#' + code);
  const foreign = st.held ? ` · ${(st.foreign / 100).toFixed(1)}% foreign` : '';
  $('stock-read').textContent = `${st.code} · ${st.name} — ${st.count} holder${st.count === 1 ? '' : 's'} above 1% own ${(st.held / 100).toFixed(1)}%${foreign}`;
  stockTable.render(st.rows, { reset: true });
  if (scroll) $('stock-input').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ── Fig. III: one holder ──
const holderTable = dataTable({
  table: $('holder-table'),
  sort: { key: 'bpsNow', dir: -1 },
  cols: [
    { key: 'holder', head: 'Holder', desc: 'Shareholder, as KSEI files the name', get: r => r.holder, num: false, wide: true },
    { key: 'code', head: 'Code', desc: 'IDX ticker — click a row to open its register', get: r => r.code, num: false },
    { key: 'company', head: 'Company', desc: 'Listed company', get: r => r.stock.name, num: false, phone: false, sortValue: r => r.stock.name },
    { key: 'bpsNow', head: 'Stake', desc: 'Share of the company on the latest register', get: r => pct(r.bpsNow), sortValue: r => r.bpsNow ?? 0 },
    { key: 'size', head: 'Change', desc: 'Change since the earlier register, percentage points', get: r => r.kind === 'same' ? '—' : pp(r.delta), cls: r => tone(r.delta), sortValue: r => r.delta },
  ],
  count: $('holder-count'), more: $('holder-more'), noun: ['stake', 'stakes'],
});

let holderIndex = [];   // [{ id, name, rows }]
function renderHolder() {
  const q = $('holder-input').value.trim().toLowerCase();
  // No table at all until there is something to look for.
  $('holder-table').closest('.table-wrap').hidden = q.length < 3;
  if (q.length < 3) { holderTable.render([], { reset: true }); $('holder-count').textContent = ''; return; }
  // Match on any spelling, then show every stake of the matched holders.
  const hits = holderIndex.filter(h => h.names.some(n => n.includes(q)));
  holderTable.render(hits.flatMap(h => h.rows), { reset: true });
}

function buildHolderIndex(holders) {
  const map = new Map();
  for (const st of stocks) for (const r of st.rows) {
    if (!map.has(r.holderId)) map.set(r.holderId, { id: r.holderId, names: new Set(), rows: [] });
    const h = map.get(r.holderId);
    h.names.add(holders[r.holderId].toLowerCase());
    h.rows.push(r);
  }
  holderIndex = [...map.values()].map(h => ({ ...h, names: [...h.names] }));
}

// ── Tab. A: every stock ──
const stockList = dataTable({
  table: $('data-table'),
  sort: { key: 'held', dir: -1 },
  cols: [
    { key: 'code', head: 'Code', desc: 'IDX ticker — click a row to open its register', get: s => s.code, num: false },
    { key: 'name', head: 'Company', desc: 'Listed company', get: s => s.name, num: false, wide: true, phone: false },
    { key: 'count', head: 'Holders', desc: 'Holders above 1%', get: s => s.count },
    { key: 'held', head: 'Held', desc: 'Share owned by all holders above 1% together', get: s => (s.held / 100).toFixed(1) + '%' },
    { key: 'heldChange', head: 'Change', desc: 'Change in that share since the earlier register, percentage points', get: s => pp(s.heldChange), cls: s => tone(s.heldChange) },
    { key: 'foreign', head: 'Foreign', desc: 'Share owned by foreign holders above 1%', get: s => (s.foreign / 100).toFixed(1) + '%', phone: false },
    { key: 'top', head: 'Largest holder', desc: 'The single biggest holder on the register', get: s => s.top ? `${s.top.holder} (${pct(s.top.bpsNow)})` : '—', num: false, wide: true, phone: false, sortValue: s => s.top?.bpsNow ?? 0 },
  ],
  count: $('row-count'), more: $('row-more'), noun: ['stock', 'stocks'],
});

function renderList() {
  const q = $('search-input').value.trim().toLowerCase();
  stockList.render(q ? stocks.filter(s => s.code.toLowerCase().includes(q) || s.name.toLowerCase().includes(q)) : stocks, { reset: true });
}

// A click on any row that carries a ticker opens that stock in Fig. II. Every
// table's cells are text, so the code is read back from the row's own column.
function openFromRow(table, codeCol) {
  table.addEventListener('click', e => {
    const tr = e.target.closest('tbody tr');
    const code = tr?.cells[codeCol]?.textContent;
    if (code && byCode.has(code)) showStock(code, { scroll: true });
  });
  table.style.cursor = 'pointer';
}

// ── Fetch ──
async function fetchData() {
  try {
    const payload = await getJson(DATA);
    if (!payload.success || !payload.rows?.length) {
      setFreshness(null);
      $('held-verdict').textContent = 'The register is not available yet.';
      return;
    }
    stocks = unpack(payload);
    byCode = new Map(stocks.map(s => [s.code, s]));
    moves = payload.prevAsOf ? stocks.flatMap(s => s.rows).filter(r => r.kind !== 'same') : [];
    // A month-end register is published days later and replaced a month on:
    // older than ~7 weeks means the update has stopped.
    setFreshness(payload.asOf, { staleAfter: 50, label: 'Register' });
    renderLede(payload);
    buildHolderIndex(payload.holders);
    $('stock-codes').replaceChildren(...stocks.map(s => {
      const o = document.createElement('option');
      o.value = s.code; o.label = s.name;
      return o;
    }));
    renderMoves();
    renderList();
    renderHolder();
    const fromHash = location.hash.slice(1).toUpperCase();
    showStock(byCode.has(fromHash) ? fromHash : byCode.has('BBCA') ? 'BBCA' : stocks[0].code);
    if (byCode.has(fromHash)) $('stock-input').scrollIntoView({ block: 'start' });
  } catch (err) {
    console.error('Failed to load the ownership register:', err);
    setFreshnessError(err.message);
    $('held-verdict').textContent = 'The register could not be loaded. Reload the page to try again.';
  }
}

// ── Controls ──
document.querySelectorAll('#move button').forEach(btn => btn.addEventListener('click', () => {
  move = btn.dataset.move;
  document.querySelectorAll('#move button').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
  renderMoves();
}));
$('stock-input').addEventListener('input', debounce(() => {
  const code = $('stock-input').value.trim().toUpperCase();
  if (code !== currentCode && byCode.has(code)) showStock(code);
}, 150));
$('holder-input').addEventListener('input', debounce(renderHolder, 200));
$('search-input').addEventListener('input', debounce(renderList, 150));
openFromRow($('move-table'), 0);
openFromRow($('holder-table'), 1);
openFromRow($('data-table'), 0);
window.addEventListener('hashchange', () => {
  const code = location.hash.slice(1).toUpperCase();
  if (code !== currentCode && byCode.has(code)) showStock(code, { scroll: true });
});

fetchData();
