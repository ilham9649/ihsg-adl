// The Public Expose page: every public expose filed with the IDX, from the
// research bucket. /api/expose lists the filings; the PDFs are served by
// CloudFront straight from the bucket (/idx-public-expose/…), never through
// the API. Filtering is all in the browser: ~6,700 rows.
//
// #CODE in the URL shows one company's filings, so a link can point at them.

import { getJson, setFreshness, setFreshnessError, debounce } from './shared.js';
import { dataTable } from './table.js';
import { dateText, shortName } from './format.js';

const PDF_ROOT = '/idx-public-expose/decks';
const KINDS = { materi: 'Presentation', hasil: 'Report', other: 'Other' };
// The archive is filled by hand, not by a daily job: a month without a new
// filing is normal, more than that means it has stopped being topped up.
const STALE_AFTER = 31;

const $ = id => document.getElementById(id);
const count = n => n.toLocaleString('en-US');
const month = ds => dateText(ds, { day: undefined });

const state = { kind: 'all', year: '', query: '' };
let rows = [];
let codes = new Set();
let table = null;

function megabytes(bytes) {
  if (bytes < 1e6) return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
}

// The code: a link to the company's own filings (#CODE), so the hash drives it.
function codeCell(r) {
  const a = document.createElement('a');
  a.className = 'ex-code';
  a.href = `#${r.code}`;
  a.textContent = r.code;
  a.title = `Every filing by ${r.code}`;
  return a;
}

// One link per PDF, sized so a reader can tell a cover letter from a deck.
function filesCell(r) {
  const wrap = document.createElement('span');
  wrap.className = 'ex-files';
  r.parts.forEach(([, bytes, file], i) => {
    const a = document.createElement('a');
    a.className = 'ex-pdf';
    a.href = `${PDF_ROOT}/${r.code}/${encodeURIComponent(file)}`;
    a.target = '_blank';
    a.rel = 'noopener';
    const n = r.parts.length > 1 ? `PDF ${i + 1}` : 'PDF';
    a.setAttribute('aria-label', `${r.code} ${KINDS[r.kind].toLowerCase()}, filed ${dateText(r.date)}: ${n} of ${r.parts.length}, ${megabytes(bytes)}`);
    const name = document.createElement('span');
    name.textContent = n;
    const size = document.createElement('span');
    size.className = 'ex-size';
    size.textContent = megabytes(bytes);
    a.append(name, size);
    wrap.append(a);
  });
  return wrap;
}

const COLS = [
  { key: 'date', head: 'Filed', desc: 'The day the IDX posted the filing', num: false, get: r => dateText(r.date) },
  { key: 'code', head: 'Stock', desc: 'The IDX code: tap it for every filing by the company', num: false, node: codeCell },
  { key: 'name', head: 'Company', desc: "The company's name, as Yahoo Finance gives it", num: false, wide: true, phone: false,
    get: r => (r.name ? shortName(r.name) : '—'), title: r => r.name || '', sortValue: r => (r.name ? shortName(r.name).toLowerCase() : null) },
  { key: 'kind', head: 'Filing', desc: 'Presentation: the slides. Report: the company\'s account of the event. Other: filed under neither',
    num: false, get: r => KINDS[r.kind], sortValue: r => KINDS[r.kind] },
  { head: 'PDFs', desc: 'Opens the file the company filed, in a new tab', num: false, cls: () => 'td-files', node: filesCell },
];

/** Does a row match the search? A code from its start, a name anywhere in it. */
function matches(r, q) {
  if (!q) return true;
  if (r.code.startsWith(q.toUpperCase())) return true;
  return r.name ? r.name.toLowerCase().includes(q.toLowerCase()) : false;
}

function apply({ reset = true } = {}) {
  const q = state.query.trim();
  const scoped = rows.filter(r => (!state.year || r.date.startsWith(state.year)) && matches(r, q));
  // Each kind's count under the year and search, so a button never promises rows it can't show.
  const n = { all: scoped.length, materi: 0, hasil: 0, other: 0 };
  for (const r of scoped) n[r.kind]++;
  document.querySelectorAll('[data-count]').forEach(el => { el.textContent = count(n[el.dataset.count]); });
  const shown = state.kind === 'all' ? scoped : scoped.filter(r => r.kind === state.kind);
  table.render(shown, { reset });
  $('table').parentElement.hidden = shown.length === 0;
  $('empty').hidden = shown.length > 0;
  renderFocus(q, scoped);
}

// One company asked for by its code: its full name and span, since a phone
// hides the name column, and the way back to every company.
function renderFocus(q, scoped) {
  const el = $('focus');
  const code = q.toUpperCase();
  if (!codes.has(code)) { el.hidden = true; return; }
  const own = rows.filter(r => r.code === code);
  const name = own[0].name;
  const strong = document.createElement('b');
  strong.textContent = code;
  const parts = [strong, name ? ` ${shortName(name)}` : ''];
  const dates = own.map(r => r.date).sort();
  const span = dates.length > 1 ? `${month(dates[0])} – ${month(dates.at(-1))}` : dateText(dates[0]);
  parts.push(` · ${count(own.length)} ${own.length === 1 ? 'filing' : 'filings'}, ${span}`);
  if (scoped.length < own.length) parts.push(` (${count(scoped.length)} in ${state.year})`);
  const back = document.createElement('a');
  back.href = '#';
  back.className = 'ex-back';
  back.textContent = 'Every company';
  el.replaceChildren(...parts, ' · ', back);
  el.hidden = false;
}

function setQuery(q, { fromHash = false } = {}) {
  state.query = q;
  const input = $('search-input');
  if (input.value !== q) input.value = q;
  // An exact code goes in the URL, so the view can be linked; anything else leaves it.
  const code = q.trim().toUpperCase();
  if (!fromHash) history.replaceState(null, '', codes.has(code) ? `#${code}` : location.pathname);
  apply();
}

function fromHash() {
  const code = decodeURIComponent(location.hash.slice(1)).toUpperCase();
  setQuery(codes.has(code) ? code : '', { fromHash: true });
  if (codes.has(code)) $('filings').scrollIntoView({ block: 'start' });
}

function wire() {
  $('kind').addEventListener('click', e => {
    const b = e.target.closest('button[data-kind]');
    if (!b) return;
    state.kind = b.dataset.kind;
    $('kind').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    apply();
  });
  $('year').addEventListener('change', e => { state.year = e.target.value; apply(); });
  const search = debounce(q => setQuery(q), 150);
  $('search-input').addEventListener('input', e => search(e.target.value));
  window.addEventListener('hashchange', fromHash);
}

async function load() {
  table = dataTable({
    table: $('table'), cols: COLS, sort: { key: 'date', dir: -1 },
    count: $('table-count'), more: $('more'), noun: ['filing', 'filings'],
  });
  wire();
  try {
    const payload = await getJson('/api/expose');
    if (!payload.success) {
      setFreshness(null);
      $('error').textContent = payload.message || 'No filings on record yet.';
      $('error').hidden = false;
      return;
    }
    const names = payload.names || {};
    rows = payload.data.map(([code, date, kind, id, parts]) => ({ code, date, kind, id, parts, name: names[code] || null }));
    codes = new Set(rows.map(r => r.code));

    const first = rows.reduce((a, r) => (r.date < a ? r.date : a), rows[0].date);
    const last = rows.reduce((a, r) => (r.date > a ? r.date : a), rows[0].date);
    $('n-filings').textContent = count(payload.filings);
    $('n-files').textContent = count(payload.files);
    $('n-companies').textContent = count(payload.companies);
    $('span').textContent = `${month(first)} – ${dateText(last)}`;
    $('cov-from').textContent = dateText(first);
    $('cov-to').textContent = dateText(last);
    // The pill dates the newest filing, not the upload: an archive saved today
    // that stops in August is August's.
    setFreshness(last, { staleAfter: STALE_AFTER, label: 'Filings' });

    const years = [...new Set(rows.map(r => r.date.slice(0, 4)))].sort().reverse();
    $('year').append(...years.map(y => new Option(y, y)));

    fromHash();
  } catch (err) {
    setFreshnessError(err.message);
    $('error').textContent = 'The archive could not be loaded. Reload the page to try again.';
    $('error').hidden = false;
  }
}

load();
