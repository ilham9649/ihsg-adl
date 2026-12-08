// ──────────────────────────────────────────────
// Intrinsic value per ticker (Yahoo fundamentals-timeseries)
// ──────────────────────────────────────────────
// Two models, because one does not fit both kinds of business:
//
//   Operating companies → two-stage discounted free cash flow.
//   Banks / financials  → residual income (excess return).
//
// A bank's "free cash flow" is deposit and loan flow, not owner earnings —
// Yahoo reports 75T for BBCA, which values the balance sheet, not the
// business. The excess-return model is the standard alternative: a bank is
// worth its book value plus the present value of the returns it earns ABOVE
// its cost of equity. Both models return a per-share number, so the two sets
// still rank against each other in one list.
//
// NOTE: Yahoo's authenticated quoteSummary endpoint now returns 401. The
// fundamentals-timeseries endpoint used here needs no crumb or cookie.

import { fetchChart } from './yahoo.js';

const YAHOO_BASE = 'https://query1.finance.yahoo.com';

// Indonesia cost of capital: ~6.5% INDOGB 10y + ~6.5% equity risk premium.
// Applied flat to every name — this ranks companies, it does not price them.
// A per-name beta would imply a precision four annual reports cannot support.
export const DISCOUNT_RATE = 0.13;
export const TERMINAL_GROWTH = 0.04; // long-run nominal growth, below the discount rate
const FORECAST_YEARS = 5;
const MAX_STAGE1_GROWTH = 0.15;

// Annual carries the history; quarterly carries the freshness. Revenue stays
// annual only — a growth rate needs equal-length periods, and splicing a
// part-year onto a run of full years produces a rate that means nothing.
const FIELDS = [
  'annualFreeCashFlow',
  'annualTotalRevenue',
  'annualOperatingRevenue',
  'annualOrdinarySharesNumber',
  'annualTotalDebt',
  'annualCashAndCashEquivalents',
  'annualNetIncome',
  'annualStockholdersEquity',
  'annualCashDividendsPaid',
  'quarterlyFreeCashFlow',
  'quarterlyOrdinarySharesNumber',
  'quarterlyTotalDebt',
  'quarterlyCashAndCashEquivalents',
  'quarterlyNetIncome',
  'quarterlyStockholdersEquity',
  'quarterlyCashDividendsPaid',
].join(',');

async function getJSON(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Annual fundamentals as { field: [{ date, value }] }, oldest first. */
export async function fetchFundamentals(ticker, fields = FIELDS) {
  const end = Math.floor(Date.now() / 1000);
  const start = end - (10 * 365 * 86400);
  const data = await getJSON(
    `${YAHOO_BASE}/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(ticker)}` +
    `?symbol=${encodeURIComponent(ticker)}&type=${fields}&period1=${start}&period2=${end}&merge=false`
  );

  return parseFundamentals(data);
}

/**
 * Yahoo's timeseries answer as { field: [{ date, value }], currency }, each
 * series oldest first: latest() reads the end of a series and cagr() reads
 * both ends, so a reversed one would report a decline as growth.
 *
 * Yahoo tags every line with the currency it was filed in. A coal or energy
 * exporter (ADRO, ITMG, MEDC, PGEO, ...) files in USD though it trades in IDR,
 * and a company can switch: CUAN and SMMT moved from rupiah to dollars, so
 * their older lines say IDR and their newer ones USD. The currency is the
 * NEWEST line's, and lines filed in any other are dropped rather than mixed
 * in: read from the oldest, CUAN's dollar accounts went unconverted and it
 * showed a P/E of 426,052×. Share counts carry a currency tag too, but a
 * count is not money: they are never dropped (the index weights read them,
 * see fetchShareCounts) and never decide the currency.
 */
const isCount = field => /SharesNumber$/.test(field);

export function parseFundamentals(data) {
  const series = {};
  let newest = null;
  for (const row of data?.timeseries?.result || []) {
    const field = Object.keys(row).find(k => k !== 'meta' && k !== 'timestamp');
    if (!field) continue;
    series[field] = (row[field] || []).filter(Boolean)
      .map(v => ({ date: v.asOfDate, value: v.reportedValue?.raw, currency: v.currencyCode || null }))
      .filter(v => typeof v.value === 'number' && v.date)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (isCount(field)) continue;
    for (const v of series[field]) if (v.currency && (!newest || v.date > newest.date)) newest = v;
  }
  const out = {};
  if (newest) out.currency = newest.currency;
  for (const [field, list] of Object.entries(series)) {
    out[field] = list
      .filter(v => isCount(field) || !newest || !v.currency || v.currency === newest.currency)
      .map(({ date, value }) => ({ date, value }));
  }
  return out;
}

/**
 * Every share count Yahoo still serves for a ticker, annual and quarterly
 * merged, oldest first — what the index-movers estimate weights by (see
 * scrapers/movers.js). [] on any failure: a ticker without a share count is
 * left out of that estimate, it must never fail the breadth scrape it rides on.
 */
export async function fetchShareCounts(ticker) {
  try {
    const f = await fetchFundamentals(ticker, 'annualOrdinarySharesNumber,quarterlyOrdinarySharesNumber');
    return [...(f.annualOrdinarySharesNumber || []), ...(f.quarterlyOrdinarySharesNumber || [])]
      .sort((a, b) => a.date.localeCompare(b.date));
  } catch {
    return [];
  }
}

/**
 * Sector/industry. The free search endpoint carries it; quoteSummary is 401.
 * Retried once: under the scrape's request rate this endpoint intermittently
 * returns nothing for a ticker it will happily resolve a moment later, and a
 * missing sector costs the ticker its valuation (see valuateTicker).
 */
export async function fetchProfile(ticker) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 800));
    try {
      const data = await getJSON(
        `${YAHOO_BASE}/v1/finance/search?q=${encodeURIComponent(ticker)}&quotesCount=1&newsCount=0`
      );
      const q = (data?.quotes || []).find(x => x.symbol === ticker);
      if (q?.sector) {
        return { sector: q.sector, industry: q.industry || null, name: q.longname || q.shortname || null };
      }
    } catch { /* retry, then give up below */ }
  }
  return { sector: null, industry: null, name: null };
}

const latest = series => (series?.length ? series[series.length - 1].value : null);

const MONTHS = 2629800000; // average month, in ms

/**
 * Sum of the last four quarters — but ONLY when those four really are one year.
 *
 * Yahoo's quarterly series has holes: BBCA is missing 2025-09-30, so its last
 * four points run Jun-25 → Jun-26 and cover fifteen months with a gap in the
 * middle. Adding those up is not a trailing year, it is a wrong number that
 * looks like a right one. Four consecutive quarters span nine months from the
 * first period end to the last; anything else is rejected and the caller falls
 * back to the annual figure.
 *
 * Roughly 40% of the IDX universe passes this test.
 */
export function trailingTwelveMonths(series) {
  if (!series || series.length < 4) return null;
  const last4 = series.slice(-4);
  const span = (new Date(last4[3].date) - new Date(last4[0].date)) / MONTHS;
  if (!(span > 8 && span < 10)) return null;
  return { date: last4[3].date, value: last4.reduce((sum, q) => sum + q.value, 0) };
}

/**
 * The freshest reading of a point-in-time figure — equity, debt, cash, share
 * count. Unlike a flow, these are a snapshot, so the newest one simply wins.
 */
export function mostRecent(...series) {
  let best = null;
  for (const s of series) {
    const point = s?.length ? s[s.length - 1] : null;
    if (point && (!best || point.date > best.date)) best = point;
  }
  return best;
}

/**
 * Middle value of a series. Free cash flow swings hard year to year — one asset
 * sale or working-capital release makes a single year unrepresentative, and a
 * DCF built on that one year turns it into a perpetuity. With only four annual
 * reports the median is the robust estimate of what the business normally earns.
 */
export function median(series) {
  if (!series?.length) return null;
  const sorted = series.map(s => s.value).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Revenue history for the growth rate. Yahoo stopped filling annualTotalRevenue
 * for IDX tickers in December 2026 (ASII, TLKM: no points) while it still
 * serves annualOperatingRevenue over the same years. Total wins where it
 * exists; operating revenue stands in, so growth doesn't silently fall back to
 * the 5% default for every company.
 */
export function revenueSeries(f) {
  return f.annualTotalRevenue?.length ? f.annualTotalRevenue : (f.annualOperatingRevenue || []);
}

/** Compound annual growth across a series. Null unless both ends are positive. */
export function cagr(series) {
  if (!series || series.length < 2) return null;
  const first = series[0].value;
  const last = series[series.length - 1].value;
  if (!(first > 0) || !(last > 0)) return null;
  return Math.pow(last / first, 1 / (series.length - 1)) - 1;
}

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);

/** PV of a flow growing at `growth` for FORECAST_YEARS, then a Gordon terminal value. */
function presentValueOfGrowingFlow(flow0, growth) {
  let flow = flow0;
  let pv = 0;
  for (let year = 1; year <= FORECAST_YEARS; year++) {
    flow *= (1 + growth);
    pv += flow / Math.pow(1 + DISCOUNT_RATE, year);
  }
  const terminal = (flow * (1 + TERMINAL_GROWTH)) / (DISCOUNT_RATE - TERMINAL_GROWTH);
  return pv + terminal / Math.pow(1 + DISCOUNT_RATE, FORECAST_YEARS);
}

/**
 * Two-stage DCF. Five years of growth, then a Gordon terminal value.
 * Equity value = enterprise value − debt + cash.
 */
export function dcfPerShare(f) {
  // The trailing year joins the annual run as one more observation, the most
  // recent one, rather than replacing it. The median then stays robust AND
  // reflects the newest accounts — a single windfall still cannot set the
  // valuation, whether it lands in a filed year or the last four quarters.
  const flows = [...(f.annualFreeCashFlow || [])];
  const ttm = trailingTwelveMonths(f.quarterlyFreeCashFlow);
  if (ttm && (!flows.length || ttm.date > flows[flows.length - 1].date)) flows.push(ttm);

  const fcf0 = median(flows);
  const sharesPoint = mostRecent(f.annualOrdinarySharesNumber, f.quarterlyOrdinarySharesNumber);
  const shares = sharesPoint?.value;
  if (!(fcf0 > 0) || !(shares > 0)) return null;

  const growth = clamp(cagr(revenueSeries(f)) ?? 0.05, 0, MAX_STAGE1_GROWTH);
  const enterprise = presentValueOfGrowingFlow(fcf0, growth);

  const debt = mostRecent(f.annualTotalDebt, f.quarterlyTotalDebt);
  const cash = mostRecent(f.annualCashAndCashEquivalents, f.quarterlyCashAndCashEquivalents);
  const equity = enterprise - (debt?.value || 0) + (cash?.value || 0);

  return {
    fairValue: equity / shares,
    growth,
    model: 'dcf',
    basis: ttm ? 'trailing' : 'annual',
    asOf: flows[flows.length - 1]?.date || null,
  };
}

/**
 * Two-stage dividend discount model — a cross-check next to the fair value,
 * not a replacement for it. Same growth and discount assumptions as the DCF,
 * but built on cash actually paid to shareholders rather than cash the
 * business generates. A company that hoards cash flow instead of paying it
 * out will show a DDM well below its DCF/residual-income figure — that gap
 * is the finding, not a flaw in either number. Null for the roughly half of
 * the universe that pays no dividend, or an erratic one — same "omit rather
 * than estimate" rule the rest of the page follows.
 */
export function ddmPerShare(f) {
  const flows = (f.annualCashDividendsPaid || []).map(d => ({ date: d.date, value: Math.abs(d.value) }));
  const ttmRaw = trailingTwelveMonths(f.quarterlyCashDividendsPaid);
  const ttm = ttmRaw ? { date: ttmRaw.date, value: Math.abs(ttmRaw.value) } : null;
  if (ttm && (!flows.length || ttm.date > flows[flows.length - 1].date)) flows.push(ttm);

  const div0 = median(flows);
  const sharesPoint = mostRecent(f.annualOrdinarySharesNumber, f.quarterlyOrdinarySharesNumber);
  const shares = sharesPoint?.value;
  if (!(div0 > 0) || !(shares > 0)) return null;

  const growth = clamp(cagr(revenueSeries(f)) ?? 0.05, 0, MAX_STAGE1_GROWTH);
  const value = presentValueOfGrowingFlow(div0, growth);

  return {
    fairValue: value / shares,
    growth,
    model: 'ddm',
    basis: ttm ? 'trailing' : 'annual',
    asOf: flows[flows.length - 1]?.date || null,
  };
}

/**
 * Residual income (excess return) — the bank model.
 *
 *   value = book value + Σ PV[(ROE − Ke) × book value] + terminal
 *
 * Only returns above the cost of equity create value, so a bank earning
 * exactly Ke is worth exactly its book. Growth is the sustainable rate
 * ROE × retention — a bank cannot grow its balance sheet faster than the
 * equity it keeps, without raising capital.
 */
export function residualIncomePerShare(f) {
  // Book value and share count are snapshots — the newest filing wins outright.
  // Earnings and dividends are flows, so they need a whole year or nothing.
  const equityPoint = mostRecent(f.annualStockholdersEquity, f.quarterlyStockholdersEquity);
  const sharesPoint = mostRecent(f.annualOrdinarySharesNumber, f.quarterlyOrdinarySharesNumber);
  const ttmIncome = trailingTwelveMonths(f.quarterlyNetIncome);
  const ttmDividends = trailingTwelveMonths(f.quarterlyCashDividendsPaid);

  const equity = equityPoint?.value;
  const shares = sharesPoint?.value;
  const netIncome = ttmIncome ? ttmIncome.value : latest(f.annualNetIncome);
  if (!(equity > 0) || !(netIncome > 0) || !(shares > 0)) return null;

  const roe = netIncome / equity;
  // Pair the payout with the same period as the earnings it is measured against.
  const dividends = Math.abs(
    (ttmIncome && ttmDividends ? ttmDividends.value : latest(f.annualCashDividendsPaid)) || 0
  );
  const payout = clamp(dividends / netIncome, 0, 1);
  // Cap below the discount rate: a perpetual growth rate at or above the cost
  // of equity makes the terminal value infinite or negative.
  const growth = clamp(roe * (1 - payout), 0, TERMINAL_GROWTH);

  let book = equity;
  let pv = 0;
  for (let year = 1; year <= FORECAST_YEARS; year++) {
    pv += ((roe - DISCOUNT_RATE) * book) / Math.pow(1 + DISCOUNT_RATE, year);
    book *= (1 + growth);
  }
  const terminalRI = ((roe - DISCOUNT_RATE) * book) / (DISCOUNT_RATE - growth);
  const value = equity + pv + terminalRI / Math.pow(1 + DISCOUNT_RATE, FORECAST_YEARS);

  return {
    fairValue: value / shares,
    growth,
    roe,
    model: 'residual-income',
    basis: ttmIncome ? 'trailing' : 'annual',
    asOf: ttmIncome ? ttmIncome.date : (mostRecent(f.annualNetIncome)?.date || null),
  };
}

// ── Multiples: P/E and P/BV against the sector ──
//
// A third reading beside the two models, not a replacement for them. The DCF
// and excess return ask what a company is worth on its own cash or returns;
// multiples ask what the market pays for the same earnings or book value
// elsewhere in its sector. Fair value at the sector multiple:
//
//   P/E value  = EPS  × median P/E of its sector  (positive earnings only)
//   P/BV value = BVPS × median P/BV of its sector (positive book value only)
//
// It needs no forecast and no discount rate, so it reaches companies the
// models leave out: a loss-maker with positive book value still has a P/BV.
// But it is only as sane as the sector: if the whole sector is dear, its
// median is dear too. The page says so.

/** Fewest companies a sector median rests on; below this there is no benchmark. */
export const MIN_PEERS = 5;

/**
 * Earnings and book value per share, in the filing currency. Earnings are a
 * flow (trailing four quarters, else the last full year); book value and share
 * count are snapshots, so the newest filing wins. Either may be negative or
 * missing: a loss-maker has no P/E, a company with negative equity no P/BV.
 */
export function perShareBasics(f) {
  const shares = mostRecent(f.annualOrdinarySharesNumber, f.quarterlyOrdinarySharesNumber)?.value;
  if (!(shares > 0)) return null;
  const ttmIncome = trailingTwelveMonths(f.quarterlyNetIncome);
  const netIncome = ttmIncome ? ttmIncome.value : latest(f.annualNetIncome);
  const equityPoint = mostRecent(f.annualStockholdersEquity, f.quarterlyStockholdersEquity);
  const eps = netIncome != null ? netIncome / shares : null;
  const bvps = equityPoint?.value != null ? equityPoint.value / shares : null;
  if (eps == null && bvps == null) return null;
  // Dividends paid over the last year: four clean quarters, else the last full
  // year (most IDX companies pay once a year, so the quarterly series is often
  // too thin). Yahoo files payments as outflows, negative. A company with
  // earnings on file and no dividend lines at all paid nothing.
  const ttmDividends = trailingTwelveMonths(f.quarterlyCashDividendsPaid);
  const annualDividends = latest(f.annualCashDividendsPaid);
  const dividends = ttmDividends ? Math.abs(ttmDividends.value)
    : annualDividends != null ? Math.abs(annualDividends)
      : netIncome != null ? 0 : null;
  return {
    eps,
    bvps,
    dps: dividends != null ? dividends / shares : null,
    asOf: ttmIncome ? ttmIncome.date : (mostRecent(f.annualNetIncome)?.date || equityPoint?.date || null),
  };
}

const middle = values => {
  const v = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
};

/**
 * Median P/E and P/BV per sector, over the companies where each is meaningful
 * (positive earnings, positive book value). A median, not a mean: one company
 * earning next to nothing has a P/E in the thousands and would drag a mean
 * anywhere. Below MIN_PEERS the median is left out rather than resting on two
 * or three names. Returns { sector: { pe, pb, nPe, nPb } }.
 */
export function sectorMultiples(rows) {
  const by = new Map();
  for (const r of rows) {
    if (!r.sector) continue;
    if (!by.has(r.sector)) by.set(r.sector, { pe: [], pb: [], dy: [] });
    const g = by.get(r.sector);
    if (r.pe > 0) g.pe.push(r.pe);
    if (r.pb > 0) g.pb.push(r.pb);
    // Over the companies that pay: a sector of non-payers has no yield to beat.
    if (r.dy > 0) g.dy.push(r.dy);
  }
  const out = {};
  for (const [sector, g] of by) {
    out[sector] = {
      pe: g.pe.length >= MIN_PEERS ? Math.round(middle(g.pe) * 100) / 100 : null,
      pb: g.pb.length >= MIN_PEERS ? Math.round(middle(g.pb) * 100) / 100 : null,
      dy: g.dy.length >= MIN_PEERS ? Math.round(middle(g.dy) * 1e4) / 1e4 : null,
      nPe: g.pe.length,
      nPb: g.pb.length,
      nDy: g.dy.length,
    };
  }
  return out;
}

/**
 * Each row's value at its sector's median multiple, and the gap to its price.
 * Null wherever the company or its sector has no usable multiple.
 */
export function attachSectorValues(rows, sectors) {
  const round = v => (v == null ? null : Math.round(v * 100) / 100);
  for (const r of rows) {
    const m = sectors[r.sector] || {};
    const peValue = r.eps > 0 && m.pe ? r.eps * m.pe : null;
    const pbValue = r.bvps > 0 && m.pb ? r.bvps * m.pb : null;
    r.peValue = round(peValue);
    r.pbValue = round(pbValue);
    r.peUpside = peValue != null ? peValue / r.price - 1 : null;
    r.pbUpside = pbValue != null ? pbValue / r.price - 1 : null;
  }
  return rows;
}

/**
 * The IHSG priced as if it were one company: its P/E, P/BV and estimated
 * worth, from every member's own figures weighted as the index weights it.
 *
 * `stocks` is one session from the movers ([ticker, pts, pct, weightBp, sector]:
 * free-float weights, capped at 9%, HSC stocks out — the index's own). Those
 * weights are going INTO the session, so each is rolled forward by the stock's
 * move to sit at the close the valuation prices are taken at.
 *
 * P/E and P/BV are the index's market value over its earnings (book), not an
 * average of ratios: Σw / Σ(w × E/P). So a loss-maker counts, as negative
 * earnings, and one company on 800× moves the figure by its earnings, not by
 * its ratio. Worth is each covered company's estimate over its price, weighted
 * and floored at zero (a shareholder can lose the price, never more), then
 * applied to the close.
 *
 * Coverage is the share of index weight each figure rests on; a missing
 * company is left out, never counted as zero.
 *
 * Returns null with no weights; else { date, close, weight, pe, pb, worthRatio,
 * worth, coverage, belowWorth, lossShare, sectors: [same figures by sector],
 * weights: { ticker: % of the index } }.
 */
export function indexValuation({ date, close, stocks, rows, multiples }) {
  const perShare = new Map(multiples.map(m => [m.ticker, m]));
  const worth = new Map(rows.map(r => [r.ticker, r]));
  const blank = () => ({ w: 0, eW: 0, eY: 0, bW: 0, bY: 0, dW: 0, dY: 0, fW: 0, fY: 0, below: 0, loss: 0 });
  const total = blank();
  const bySector = new Map();
  const weights = {};
  for (const [ticker, , pct, bp, sector] of stocks) {
    if (!(bp > 0)) continue;
    const w = bp * (1 + (pct || 0) / 100);
    weights[ticker] = w;
    const groups = [total];
    if (sector) {
      if (!bySector.has(sector)) bySector.set(sector, blank());
      groups.push(bySector.get(sector));
    }
    const m = perShare.get(ticker), v = worth.get(ticker);
    for (const g of groups) {
      g.w += w;
      if (m?.price > 0 && m.eps != null) { g.eW += w; g.eY += w * m.eps / m.price; if (m.eps < 0) g.loss += w; }
      if (m?.price > 0 && m.bvps != null) { g.bW += w; g.bY += w * m.bvps / m.price; }
      if (m?.price > 0 && m.dps != null) { g.dW += w; g.dY += w * m.dps / m.price; }
      if (v?.price > 0 && v.fairValue != null) { g.fW += w; g.fY += w * Math.max(0, v.fairValue) / v.price; if (v.fairValue > v.price) g.below += w; }
    }
  }
  if (!(total.w > 0)) return null;
  const r2 = x => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);
  const r4 = x => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);
  // A group whose earnings (or book) net to nothing or less has no multiple.
  const figures = g => ({
    weight: r4(g.w / total.w),
    pe: g.eY > 0 ? r2(g.eW / g.eY) : null,
    pb: g.bY > 0 ? r2(g.bW / g.bY) : null,
    // A yield is already per rupiah of price, so it averages straight.
    dividendYield: g.dW > 0 ? r4(g.dY / g.dW) : null,
    worthRatio: g.fW > 0 ? r4(g.fY / g.fW) : null,
    coverage: { earnings: r4(g.eW / g.w), book: r4(g.bW / g.w), dividends: r4(g.dW / g.w), worth: r4(g.fW / g.w) },
    belowWorth: g.fW > 0 ? r4(g.below / g.fW) : null,
    lossShare: r4(g.loss / g.w),
  });
  const index = figures(total);
  return {
    date,
    close,
    ...index,
    worth: index.worthRatio != null && close > 0 ? Math.round(close * index.worthRatio) : null,
    sectors: [...bySector].map(([sector, g]) => ({ sector, ...figures(g) })).sort((a, b) => b.weight - a.weight),
    // Each member's share of the index at the close, in percent, for the
    // company table. Kept with the latest reading only, not the history.
    weights: Object.fromEntries(Object.entries(weights).map(([t, w]) => [t, Math.round(w / total.w * 1e5) / 1e3])),
  };
}

/**
 * Today's reading into the stored history: one compact row per session
 * ([date, close, pe, pb, worthRatio, dividendYield]), oldest first; rows
 * written before the yield existed end at worthRatio. A second run on the same
 * session (a weekend night, a manual refresh) replaces that session's row.
 */
export function mergeIndexHistory(history, index) {
  const row = [index.date, index.close, index.pe, index.pb, index.worthRatio, index.dividendYield ?? null];
  return [...(history || []).filter(h => h[0] !== index.date), row].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

const FINANCIAL_SECTORS = new Set(['Financial Services', 'Financial']);

export function isFinancial(profile) {
  return FINANCIAL_SECTORS.has(profile?.sector);
}

// Every IDX ticker trades in IDR, but a handful of exporters (coal, energy,
// geothermal — ADRO, ITMG, MEDC, PGEO, ...) file their accounts in USD. Left
// unconverted, that per-share fair value lands ~15,000x too small and reads
// as the company being worthless. One rate, fetched once and reused for the
// whole run rather than once per ticker.
const fxRateToIdr = new Map([['IDR', Promise.resolve(1)]]);

function fetchFxToIdr(currency) {
  if (!fxRateToIdr.has(currency)) {
    const symbol = currency === 'USD' ? 'IDR=X' : `${currency}IDR=X`;
    fxRateToIdr.set(currency, fetchChart(symbol, 5)
      .then(bars => (bars.length ? bars[bars.length - 1].close : null))
      .catch(() => null));
  }
  return fxRateToIdr.get(currency);
}

/**
 * Value one ticker. Returns null when the inputs cannot support a valuation.
 *
 * An unknown sector is disqualifying, not a default. Yahoo's search endpoint
 * does not index every IDX code (MREI, a reinsurer, is one), and defaulting
 * those to the cash flow model values an insurer on its float — the exact
 * error the two-model split exists to prevent. Better to omit a company than
 * to publish a number built the wrong way.
 */
export async function valuateTicker(ticker, { sectors = null, multiples = null } = {}) {
  const [fundamentals, profile, bars] = await Promise.all([
    fetchFundamentals(ticker).catch(() => ({})),
    fetchProfile(ticker).catch(() => ({ sector: null })),
    fetchChart(ticker, 10).catch(() => []),
  ]);

  // Every sector Yahoo names is kept, valued or not: the front page's sector
  // heatmap and rotation map need the whole listing, not just the ~40% valued.
  if (sectors && profile.sector) sectors[ticker.replace(/\.JK$/, '')] = profile.sector;

  const price = bars.length ? bars[bars.length - 1].close : null;
  if (!(price > 0)) return null;
  if (!profile.sector) return null;

  // Fundamentals and price must share a currency before they're compared —
  // a USD fair value against an IDR price is not a discount, it's a unit error.
  const fxRate = await fetchFxToIdr(fundamentals.currency || 'IDR');
  if (!(fxRate > 0)) return null;

  // Multiples are collected before the models run: they cover companies the
  // models can't value (a loss-maker still has a book value). The sector
  // medians need the whole listing, so buildValuations finishes them.
  const basics = perShareBasics(fundamentals);
  if (multiples && basics) {
    const eps = basics.eps != null ? basics.eps * fxRate : null;
    const bvps = basics.bvps != null ? basics.bvps * fxRate : null;
    const dps = basics.dps != null ? basics.dps * fxRate : null;
    const pe = eps > 0 ? price / eps : null;
    const pb = bvps > 0 ? price / bvps : null;
    // Kept whenever either figure is known, even with neither ratio positive:
    // the index's P/E counts a loss-maker's earnings, and its P/BV a negative book.
    if (eps != null || bvps != null) {
      multiples.push({
        ticker: ticker.replace(/\.JK$/, ''),
        name: profile.name || null,
        sector: profile.sector,
        price,
        eps: eps != null ? Math.round(eps * 100) / 100 : null,
        bvps: bvps != null ? Math.round(bvps * 100) / 100 : null,
        dps: dps != null ? Math.round(dps * 100) / 100 : null,
        pe: pe != null ? Math.round(pe * 100) / 100 : null,
        pb: pb != null ? Math.round(pb * 100) / 100 : null,
        // Dividend yield: what a year's dividends pay on today's price.
        dy: dps != null ? Math.round(dps / price * 1e4) / 1e4 : null,
        asOf: basics.asOf,
      });
    }
  }

  const financial = isFinancial(profile);
  const valued = financial ? residualIncomePerShare(fundamentals) : dcfPerShare(fundamentals);
  if (!valued || !isFinite(valued.fairValue)) return null;
  valued.fairValue *= fxRate;

  // DDM runs regardless of sector — unlike the DCF/residual-income split, it
  // doesn't need to know what kind of business this is, only what it pays out.
  const ddm = ddmPerShare(fundamentals);
  const ddmFairValue = ddm && isFinite(ddm.fairValue) ? Math.round(ddm.fairValue * fxRate * 100) / 100 : null;

  const reports = (financial ? fundamentals.annualNetIncome : fundamentals.annualFreeCashFlow) || [];

  return {
    ticker: ticker.replace(/\.JK$/, ''),
    name: profile.name || null,
    sector: profile.sector || null,
    price,
    fairValue: Math.round(valued.fairValue * 100) / 100,
    upside: valued.fairValue / price - 1,
    growth: valued.growth,
    roe: valued.roe ?? null,
    model: valued.model,
    // Dividend discount model, alongside the primary model as a cross-check —
    // not a competing rank. Null when the company pays no reliable dividend.
    ddmFairValue,
    // Which accounts this row rests on. Only about 40% of the universe files
    // four clean consecutive quarters, so the ranking is mixed-vintage: the
    // page prints asOf per row rather than implying one common date. `basis`
    // is not charted — it is kept because it is the only way to tell an annual
    // fallback from a trailing year that happens to end 31 December, which is
    // what you need when diagnosing why a row looks stale.
    basis: valued.basis,
    asOf: valued.asOf || reports[reports.length - 1]?.date || null,
  };
}

/**
 * Value every ticker, cheapest first. Rate limited like the breadth scrape;
 * each ticker costs three Yahoo calls, so this runs longer than the daily job.
 * Also returns `sectors` ({ code: sector }) for every ticker Yahoo names one
 * for, and `multiples` (P/E, P/BV and their values at the sector median, for
 * every company with positive earnings or book value) with `sectorMedians` —
 * all collected on the same calls, at no extra cost.
 */
export async function buildValuations(tickers, { batchSize = 6, batchDelay = 1500 } = {}) {
  const rows = [];
  const sectors = {};
  const multiples = [];
  let failed = 0;

  for (let i = 0; i < tickers.length; i += batchSize) {
    const batch = tickers.slice(i, i + batchSize);
    const results = await Promise.all(batch.map(t => valuateTicker(t, { sectors, multiples }).catch(() => null)));
    for (const row of results) {
      if (row) rows.push(row);
      else failed++;
    }
    if (i + batchSize < tickers.length) {
      await new Promise(r => setTimeout(r, batchDelay));
    }
  }

  rows.sort((a, b) => b.upside - a.upside);
  const sectorMedians = sectorMultiples(multiples);
  attachSectorValues(multiples, sectorMedians);
  return { rows, failed, sectors, multiples, sectorMedians };
}
