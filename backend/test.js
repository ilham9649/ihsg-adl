// ──────────────────────────────────────────────
// Unit Tests for IHSG A/D Backend
// Run with: node --test backend/test.js
// ──────────────────────────────────────────────

import { strictEqual, ok, deepStrictEqual } from 'node:assert';
import { test, describe } from 'node:test';

import { foldTicker, foldAboveMa, computeSeries, isStaleComparison, parseChart } from './scrapers/yahoo.js';
import { FALLBACK_TICKERS, IDX_TICKERS, DELISTED_TICKERS, getAllTickers } from './lib/tickers.js';
import { dcfPerShare, residualIncomePerShare, isFinancial, median, trailingTwelveMonths, mostRecent, DISCOUNT_RATE, TERMINAL_GROWTH, perShareBasics, sectorMultiples, attachSectorValues, MIN_PEERS, revenueSeries, indexValuation, mergeIndexHistory, parseFundamentals } from './scrapers/valuation.js';
import { parseRssItems, mergeHeadlines, filterToday } from './scrapers/news.js';
import { parseScoreResponse, buildPrompt, MAX_EVENTS } from './scrapers/sentiment.js';
import { weeklyCloses, ma200wSnapshot, summarizeMa200w, weeklyDistances, indexWeekly, thinWeekly, TRAIL_WEEKS } from './scrapers/ma200w.js';
import { valueOn, capWeights, computeMovers, moversHistoryStart, aggregateMovers, aggregateSession, parseRange } from './scrapers/movers.js';
import { monthsSpanned } from './lib/dates.js';
import { parseStat, buildFloatSnapshot, MIN_COVERAGE } from './scrapers/freefloat.js';
import { createLedger, ledgerSpan, rankLedger, ledgerMoves } from './scrapers/ledger.js';
import { HSC_SCHEDULE, hscExcludedOn, FLOAT_OVERRIDES, floatOverrideOn } from './lib/ihsg-rules.js';
import { percentile, windowLotsPerTrade, cutoff, pooledAverage, lpmDay, lpmSeries, constantFromDay } from './scrapers/lpm.js';
import { LPM_CONSTANTS, LPM_ACTIONS } from './fixtures/lpm-constants.js';
import { volumeRotation, intensity, lastZ, changeZ, buildStock, foreignMonths, foreignSpan } from './scrapers/bandarmology.js';
import { parseExposeKey, buildExposeIndex, EXPOSE_PREFIX } from './scrapers/expose.js';
import { readFileSync } from 'node:fs';

// Helper: assert the A/D Line cumulative invariant (adLine is a genuine running
// sum of spreads, never resets).
function assertCumulativeInvariant(series, label = '') {
  ok(series.length > 0, `${label}: series must be non-empty`);
  let expected = 0;
  for (let i = 0; i < series.length; i++) {
    expected += series[i].spread;
    strictEqual(series[i].adLine, expected, `${label}: adLine[${i}]=${series[i].adLine} must equal cumulative spread ${expected}`);
  }
  strictEqual(series[series.length - 1].adLine, series.reduce((s, d) => s + d.spread, 0),
    `${label}: final adLine must equal sum of all spreads`);
}

describe('computeSeries — cumulative A/D Line (genuine, from adjusted-close breadth)', () => {
  test('adLine is present and a perfectly cumulative sum that never resets', () => {
    const series = computeSeries([
      { date: '2026-03-16', advances: 115, declines: 315, unchanged: 68 },
      { date: '2026-03-17', advances: 289, declines: 115, unchanged: 94 },
      { date: '2026-03-25', advances: 341, declines: 94, unchanged: 63 },
    ]);
    for (const d of series) ok('adLine' in d, 'adLine field present');
    assertCumulativeInvariant(series, 'first-3-days');
  });

  test('sorts output ascending by date', () => {
    const series = computeSeries([
      { date: '2026-03-25', advances: 341, declines: 94, unchanged: 63 },
      { date: '2026-03-16', advances: 115, declines: 315, unchanged: 68 },
      { date: '2026-03-17', advances: 289, declines: 115, unchanged: 94 },
    ]);
    strictEqual(series[0].date, '2026-03-16');
    strictEqual(series[2].date, '2026-03-25');
  });
});

describe('computeSeries — phantom-day filtering', () => {
  test('drops days where advances+declines == 0 (holidays / empty scrapes)', () => {
    const series = computeSeries([
      { date: '2026-05-13', advances: 200, declines: 100, unchanged: 199 },
      { date: '2026-05-14', advances: 0, declines: 0, unchanged: 499 },   // holiday, forward-filled
      { date: '2026-05-15', advances: 0, declines: 0, unchanged: 499 },
      { date: '2026-05-16', advances: 300, declines: 50, unchanged: 149 },
    ]);
    const dates = series.map(d => d.date);
    ok(!dates.includes('2026-05-14'));
    ok(!dates.includes('2026-05-15'));
    strictEqual(series.length, 2);
  });
});

describe('computeSeries — ratio & spread', () => {
  test('ratio = advances/declines, spread = advances - declines', () => {
    const [d] = computeSeries([{ date: '2026-01-01', advances: 300, declines: 100, unchanged: 50 }]);
    strictEqual(d.spread, 200);
    strictEqual(d.ratio, 3);
  });

  test('ratio is 100 when declines == 0 but advances > 0', () => {
    const [d] = computeSeries([{ date: '2026-01-01', advances: 400, declines: 0, unchanged: 50 }]);
    strictEqual(d.ratio, 100);
  });
});

describe('computeSeries — % Advancing (oscillating breadth)', () => {
  test('pctAdvancing = advances / (advances + declines) * 100, unchanged excluded', () => {
    const [d] = computeSeries([{ date: '2026-01-01', advances: 300, declines: 100, unchanged: 999 }]);
    strictEqual(d.pctAdvancing, 75); // 300 / 400, independent of unchanged
  });

  test('oscillates around 50 and stays within [0, 100]', () => {
    const series = computeSeries([
      { date: '2026-01-01', advances: 90, declines: 10, unchanged: 5 },   // 90%
      { date: '2026-01-02', advances: 20, declines: 80, unchanged: 5 },   // 20%
      { date: '2026-01-03', advances: 50, declines: 50, unchanged: 5 },   // 50%
    ]);
    strictEqual(series[0].pctAdvancing, 90);
    strictEqual(series[1].pctAdvancing, 20);
    strictEqual(series[2].pctAdvancing, 50);
    for (const d of series) ok(d.pctAdvancing >= 0 && d.pctAdvancing <= 100, 'in [0,100]');
  });
});

describe('computeSeries — McClellan oscillator', () => {
  test('McClellan is finite and warms up over the series (no monotonic drift)', () => {
    const counts = [];
    for (let i = 0; i < 200; i++) {
      const date = new Date(2024, 0, 1 + i).toISOString().split('T')[0];
      counts.push({ date, advances: 250 + (i % 50), declines: 250 - (i % 50), unchanged: 0 });
    }
    const series = computeSeries(counts);
    const last = series[series.length - 1];
    strictEqual(typeof last.mcClellan, 'number');
    ok(Number.isFinite(last.mcClellan), 'McClellan must be finite');
    ok(Math.abs(last.mcClellan) < 1000, 'McClellan in plausible range');
  });
});

// One bar per calendar day from `start`, closes from `closes`; bars from index
// `gapAt` on are shifted `gapDays` later (a suspension).
function dailyBars(closes, start = '2026-01-01', gapAt = -1, gapDays = 0) {
  const t0 = new Date(start + 'T00:00:00Z').getTime();
  return closes.map((c, k) => ({
    date: new Date(t0 + (k + (gapAt >= 0 && k >= gapAt ? gapDays : 0)) * 864e5).toISOString().slice(0, 10),
    adjClose: c,
  }));
}

describe('foldAboveMa — % of stocks above their own 200-day MA', () => {
  test('counts a stock only from its 200th bar, strictly above the mean', () => {
    // 199 bars at 100, then 101 (mean 100.005 → above), then 100 (mean 100.01 → below)
    const dayMap = foldAboveMa({}, dailyBars([...Array(199).fill(100), 101, 100]));
    const dates = Object.keys(dayMap).sort();
    strictEqual(dates.length, 2, 'no count before 200 bars');
    strictEqual(dayMap[dates[0]].above200, 1);
    strictEqual(dayMap[dates[0]].ma200Count, 1);
    strictEqual(dayMap[dates[1]].above200 || 0, 0);
    strictEqual(dayMap[dates[1]].ma200Count, 1);
  });

  test('a flat stock (pinned at the floor) sits ON its line, not above it', () => {
    const rows = Object.values(foldAboveMa({}, dailyBars(Array(205).fill(50))));
    strictEqual(rows.length, 6);
    ok(rows.every(r => r.ma200Count === 1 && !r.above200));
  });

  test('the window is a rolling 200 bars', () => {
    // 200 bars at 10, 200 at 1000, then 999: the mean is now 1000 → below.
    const dayMap = foldAboveMa({}, dailyBars([...Array(200).fill(10), ...Array(200).fill(1000), 999]));
    strictEqual(dayMap[Object.keys(dayMap).sort().pop()].above200 || 0, 0);
  });

  test('a suspension longer than 30 days restarts the window', () => {
    // 250 bars, a 60-day halt, then 150 more: none of the 150 has 200 bars of its own.
    const dayMap = foldAboveMa({}, dailyBars(Array.from({ length: 400 }, (_, k) => k + 1), '2020-01-01', 250, 60));
    strictEqual(Object.keys(dayMap).length, 51, 'only bars 200..250 of the first stretch count');
  });

  test('computeSeries turns the counts into pctAbove200, null before any stock qualifies', () => {
    const series = computeSeries([
      { date: '2026-01-01', advances: 5, declines: 5, unchanged: 0 },
      { date: '2026-01-02', advances: 5, declines: 5, unchanged: 0, above200: 3, ma200Count: 12 },
    ]);
    strictEqual(series[0].pctAbove200, null);
    strictEqual(series[1].pctAbove200, 25);
  });
});

describe('foldTicker — the breadth count the nightly refresh runs', () => {
  const bar = (date, adjClose, close = adjClose) => ({ date, adjClose, close });

  test('each ticker adds its own advance, decline or unchanged to the day', () => {
    const days = {};
    foldTicker(days, [bar('2026-01-01', 100), bar('2026-01-02', 101), bar('2026-01-05', 99)]);
    foldTicker(days, [bar('2026-01-01', 50), bar('2026-01-02', 50), bar('2026-01-05', 51)]);
    deepStrictEqual(days['2026-01-02'], { date: '2026-01-02', advances: 1, declines: 0, unchanged: 1 });
    deepStrictEqual(days['2026-01-05'], { date: '2026-01-05', advances: 1, declines: 1, unchanged: 0 });
    strictEqual(days['2026-01-01'], undefined); // a first bar has nothing to compare with
  });

  test('classifies on the adjusted close: an ex-dividend drop is not a decline', () => {
    const days = foldTicker({}, [bar('2024-03-13', 100, 5000), bar('2024-03-14', 100.2, 4810)]);
    strictEqual(days['2024-03-14'].advances, 1);
  });

  test('skips the one comparison across a long halt, counts the rest', () => {
    const days = foldTicker({}, [bar('2016-10-19', 10), bar('2016-10-20', 11), bar('2017-02-21', 18), bar('2017-02-22', 17)]);
    strictEqual(days['2017-02-21'], undefined); // 124 days apart: a reopening, not a move
    strictEqual(days['2017-02-22'].declines, 1);
  });

  test('feeds through computeSeries', () => {
    const days = {};
    foldTicker(days, [bar('2026-01-01', 1), bar('2026-01-02', 2), bar('2026-01-05', 3)]);
    foldTicker(days, [bar('2026-01-01', 1), bar('2026-01-02', 2), bar('2026-01-05', 1)]);
    const series = computeSeries(Object.values(days));
    strictEqual(series.length, 2);
    strictEqual(series[0].spread, 2);
    strictEqual(series[1].spread, 0);
  });
});

describe('Ticker Discovery — FALLBACK_TICKERS', () => {
  test('fallback list is non-empty, valid, unique, and includes majors', () => {
    ok(FALLBACK_TICKERS.length > 0);
    ok(FALLBACK_TICKERS.every(t => /^[A-Z0-9]{3,6}$/.test(t)), 'all valid format');
    strictEqual(new Set(FALLBACK_TICKERS).size, FALLBACK_TICKERS.length, 'all unique');
    ok(['BBCA', 'BBRI', 'TLKM', 'ASII', 'UNVR'].every(t => FALLBACK_TICKERS.includes(t)), 'majors present');
  });
});

describe('Delisted universe', () => {
  test('delisted codes are valid, unique, and not already listed', async () => {
    ok(DELISTED_TICKERS.every(t => /^[A-Z0-9]{3,6}$/.test(t)), 'all valid format');
    strictEqual(new Set(DELISTED_TICKERS).size, DELISTED_TICKERS.length, 'all unique');
    // A code in both lists would be counted twice every day it traded.
    const listed = new Set(IDX_TICKERS);
    const overlap = DELISTED_TICKERS.filter(t => listed.has(t));
    strictEqual(overlap.length, 0, `delisted codes must not also be listed: ${overlap}`);

    const universe = await getAllTickers();
    strictEqual(universe.length, IDX_TICKERS.length + DELISTED_TICKERS.length, 'universe includes both');
    ok(universe.every(t => t.endsWith('.JK')), 'all suffixed for Yahoo');
    ok(universe.includes('MYRX.JK'), 'a delisted name reaches the scraper');
  });
});

describe('parseChart — a traded bar Yahoo left without a close', () => {
  // ^JKSE on 2026-12-08: open/high/low present, close null and volume 0 on the
  // newest bar, while the quote already held the close.
  const at = (d, h) => Date.UTC(2026, 11, d, h) / 1000;   // IDX bars stamp 09:00 WIB = 02:00 UTC
  const chart = ({ closes = [5410.69, 5358.0, null], opens = [5424.7, 5412.3, 5366.0], quoteDay = 8 } = {}) => ({
    meta: { gmtoffset: 25200, regularMarketPrice: 5352.618, regularMarketTime: at(quoteDay, 9) },
    timestamp: [at(4, 2), at(7, 2), at(8, 2)],
    indicators: {
      quote: [{ open: opens, high: [5440, 5420, 5394], low: [5382, 5337, 5328], close: closes, volume: [1, 1, 0] }],
      adjclose: [{ adjclose: closes }],
    },
  });

  test('fills the newest bar from a same-day quote, and marks it', () => {
    const bars = parseChart(chart());
    strictEqual(bars.length, 3);
    const last = bars[2];
    strictEqual(last.date, '2026-12-08');
    strictEqual(last.close, 5352.618);
    strictEqual(last.adjClose, 5352.618);
    strictEqual(last.filled, true);
    strictEqual(bars[1].filled, undefined);
  });

  test('drops the newest bar when the quote is from another day', () => {
    const bars = parseChart(chart({ quoteDay: 7 }));
    deepStrictEqual(bars.map(b => b.date), ['2026-12-04', '2026-12-07']);
  });

  test('keeps an older hole only from a close filled on an earlier run', () => {
    const hole = chart({ closes: [5410.69, null, 5352.62] });
    deepStrictEqual(parseChart(hole).map(b => b.date), ['2026-12-04', '2026-12-08']);
    const kept = parseChart(hole, { closes: { '2026-12-07': 5358 } });
    deepStrictEqual(kept.map(b => [b.date, b.close]), [['2026-12-04', 5410.69], ['2026-12-07', 5358], ['2026-12-08', 5352.62]]);
  });

  test("never fills a holiday, and Yahoo's own close always wins", () => {
    const holiday = chart({ opens: [5424.7, null, 5366.0], closes: [5410.69, null, 5352.62] });
    deepStrictEqual(parseChart(holiday, { closes: { '2026-12-07': 5358 } }).map(b => b.date), ['2026-12-04', '2026-12-08']);
    const repaired = parseChart(chart({ closes: [5410.69, 5358.0, 5352.62] }), { closes: { '2026-12-08': 1 } });
    strictEqual(repaired[2].close, 5352.62);
    strictEqual(repaired[2].filled, undefined);
  });

  test('reads nothing from an empty result', () => {
    deepStrictEqual(parseChart(undefined), []);
  });
});

describe('isStaleComparison — cross-gap price moves', () => {
  test('consecutive trading days compare normally', () => {
    strictEqual(isStaleComparison('2026-03-16', '2026-03-17'), false);
  });

  test('a weekend or holiday week still compares', () => {
    strictEqual(isStaleComparison('2026-03-27', '2026-04-08'), false, 'Idul Fitri break');
  });

  test('a months-long suspension does not compare', () => {
    // KRAH really did halt from 2016-10-20 to 2017-02-21 before resuming.
    strictEqual(isStaleComparison('2016-10-20', '2017-02-21'), true);
  });

  test('a reassigned ticker code does not splice two companies', () => {
    strictEqual(isStaleComparison('2015-06-30', '2018-01-04'), true);
  });
});

// ── Valuation ──

// One year of annual figures, oldest first, in the shape fetchFundamentals returns.
function annual(...values) {
  return values.map((value, i) => ({ date: `${2022 + i}-12-31`, value }));
}

describe('dcfPerShare — operating companies', () => {
  test('a no-growth company discounts to its hand-computed value', () => {
    // 100 FCF, flat revenue, 1 share, no debt or cash. Stage one is five flat
    // payments; only the terminal value grows at 4%.
    let expected = 0;
    for (let t = 1; t <= 5; t++) expected += 100 / Math.pow(1 + DISCOUNT_RATE, t);
    expected += ((100 * (1 + TERMINAL_GROWTH)) / (DISCOUNT_RATE - TERMINAL_GROWTH)) / Math.pow(1 + DISCOUNT_RATE, 5);

    const v = dcfPerShare({
      annualFreeCashFlow: annual(100, 100, 100),
      annualTotalRevenue: annual(500, 500, 500),
      annualOrdinarySharesNumber: annual(1, 1, 1),
    });
    ok(Math.abs(v.fairValue - expected) < 1e-6, `expected ${expected}, got ${v.fairValue}`);
    strictEqual(v.model, 'dcf');
  });

  test('net debt reduces equity value one-for-one', () => {
    const base = { annualFreeCashFlow: annual(100, 100), annualTotalRevenue: annual(500, 500), annualOrdinarySharesNumber: annual(10, 10) };
    const clean = dcfPerShare(base);
    const levered = dcfPerShare({ ...base, annualTotalDebt: annual(200, 200) });
    ok(Math.abs((clean.fairValue - levered.fairValue) - 20) < 1e-6, '200 of debt over 10 shares is 20 per share');
  });

  test('growth is capped, so a fast grower cannot run away with the ranking', () => {
    const v = dcfPerShare({
      annualFreeCashFlow: annual(100, 100),
      annualTotalRevenue: annual(100, 1000), // 900% revenue growth
      annualOrdinarySharesNumber: annual(1, 1),
    });
    ok(v.growth <= 0.15 + 1e-9, `growth ${v.growth} must be capped at 15%`);
  });

  test('negative free cash flow yields no valuation rather than a wrong one', () => {
    strictEqual(dcfPerShare({
      annualFreeCashFlow: annual(-50, -80),
      annualTotalRevenue: annual(500, 600),
      annualOrdinarySharesNumber: annual(1, 1),
    }), null);
  });
});

describe('residualIncomePerShare — banks', () => {
  test('a bank earning exactly its cost of equity is worth book value', () => {
    // ROE == discount rate leaves zero excess return at every horizon.
    const v = residualIncomePerShare({
      annualStockholdersEquity: annual(1000, 1000),
      annualNetIncome: annual(130, 130),
      annualOrdinarySharesNumber: annual(10, 10),
      annualCashDividendsPaid: annual(-130, -130),
    });
    ok(Math.abs(v.fairValue - 100) < 1e-6, `expected book value 100/share, got ${v.fairValue}`);
    strictEqual(v.model, 'residual-income');
  });

  test('a bank earning above its cost of equity is worth more than book', () => {
    const v = residualIncomePerShare({
      annualStockholdersEquity: annual(1000, 1000),
      annualNetIncome: annual(200, 200), // 20% ROE
      annualOrdinarySharesNumber: annual(10, 10),
      annualCashDividendsPaid: annual(-100, -100),
    });
    ok(v.fairValue > 100, `20% ROE must price above book, got ${v.fairValue}`);
    ok(Math.abs(v.roe - 0.2) < 1e-9);
  });

  test('a bank earning below its cost of equity is worth less than book', () => {
    const v = residualIncomePerShare({
      annualStockholdersEquity: annual(1000, 1000),
      annualNetIncome: annual(50, 50), // 5% ROE
      annualOrdinarySharesNumber: annual(10, 10),
      annualCashDividendsPaid: annual(-25, -25),
    });
    ok(v.fairValue < 100, `5% ROE must price below book, got ${v.fairValue}`);
  });

  test('retained-earnings growth stays below the discount rate', () => {
    // 40% ROE with nothing paid out implies 40% sustainable growth, which would
    // make the terminal value negative if it were not capped.
    const v = residualIncomePerShare({
      annualStockholdersEquity: annual(1000, 1000),
      annualNetIncome: annual(400, 400),
      annualOrdinarySharesNumber: annual(10, 10),
      annualCashDividendsPaid: annual(0, 0),
    });
    ok(v.growth < DISCOUNT_RATE, `growth ${v.growth} must stay below the discount rate`);
    ok(v.fairValue > 0 && isFinite(v.fairValue), `fair value must be finite and positive, got ${v.fairValue}`);
  });

  test('a loss-making bank yields no valuation', () => {
    strictEqual(residualIncomePerShare({
      annualStockholdersEquity: annual(1000, 1000),
      annualNetIncome: annual(-50, -80),
      annualOrdinarySharesNumber: annual(10, 10),
    }), null);
  });
});

describe('isFinancial — routes a ticker to the right model', () => {
  test('a bank uses the excess-return model', () => {
    ok(isFinancial({ sector: 'Financial Services', industry: 'Banks—Regional' }));
  });

  test('a telco does not', () => {
    strictEqual(isFinancial({ sector: 'Communication Services' }), false);
  });

  test('an unknown sector falls back to the cash flow model', () => {
    strictEqual(isFinancial({}), false);
  });
});

describe('median — normalizing a volatile cash flow series', () => {
  test('an odd-length series takes the middle value', () => {
    strictEqual(median(annual(10, 500, 20)), 20);
  });

  test('an even-length series averages the middle pair', () => {
    strictEqual(median(annual(10, 20, 30, 40)), 25);
  });

  test('one exceptional year does not set the valuation', () => {
    // Three ordinary years and one asset-sale year. Using the latest figure
    // would turn a windfall into a perpetuity; the median must not.
    const windfall = dcfPerShare({
      annualFreeCashFlow: annual(100, 100, 100, 900),
      annualTotalRevenue: annual(500, 500, 500, 500),
      annualOrdinarySharesNumber: annual(1, 1, 1, 1),
    });
    const ordinary = dcfPerShare({
      annualFreeCashFlow: annual(100, 100, 100, 100),
      annualTotalRevenue: annual(500, 500, 500, 500),
      annualOrdinarySharesNumber: annual(1, 1, 1, 1),
    });
    ok(windfall.fairValue < ordinary.fairValue * 2,
      `a single 9x year must not multiply the valuation: ${windfall.fairValue} vs ${ordinary.fairValue}`);
  });

  test('a company that is usually cash-negative is not valued on its one good year', () => {
    strictEqual(dcfPerShare({
      annualFreeCashFlow: annual(-100, -80, 300, -60),
      annualTotalRevenue: annual(500, 500, 500, 500),
      annualOrdinarySharesNumber: annual(1, 1, 1, 1),
    }), null);
  });
});

// Quarterly points, oldest first, in the shape fetchFundamentals returns.
function quarters(pairs) {
  return pairs.map(([date, value]) => ({ date, value }));
}

describe('trailingTwelveMonths — a year, or nothing', () => {
  test('four consecutive quarters sum to a trailing year', () => {
    const ttm = trailingTwelveMonths(quarters([
      ['2025-09-30', 10], ['2025-12-31', 20], ['2026-03-31', 30], ['2026-06-30', 40],
    ]));
    strictEqual(ttm.value, 100);
    strictEqual(ttm.date, '2026-06-30', 'reports the period it actually ends on');
  });

  test('a missing quarter is rejected rather than silently spanning fifteen months', () => {
    // BBCA really is missing 2025-09-30. Its last four points run Jun-25 to
    // Jun-26 — four values, but not four consecutive quarters.
    strictEqual(trailingTwelveMonths(quarters([
      ['2025-03-31', 14.1], ['2025-06-30', 14.9], ['2025-12-31', 14.1],
      ['2026-03-31', 14.7], ['2026-06-30', 14.9],
    ])), null);
  });

  test('fewer than four quarters yields nothing', () => {
    strictEqual(trailingTwelveMonths(quarters([
      ['2026-03-31', 30], ['2026-06-30', 40],
    ])), null);
  });

  test('only the most recent four are considered', () => {
    const ttm = trailingTwelveMonths(quarters([
      ['2024-03-31', 999],
      ['2025-09-30', 10], ['2025-12-31', 20], ['2026-03-31', 30], ['2026-06-30', 40],
    ]));
    strictEqual(ttm.value, 100, 'the stale 2024 point must not leak in');
  });
});

describe('mostRecent — snapshots take the newest filing', () => {
  test('a quarterly snapshot beats an older annual one', () => {
    const point = mostRecent(
      quarters([['2025-12-31', 100]]),
      quarters([['2026-06-30', 130]]),
    );
    strictEqual(point.value, 130);
  });

  test('the annual figure wins when no quarterly filing is newer', () => {
    const point = mostRecent(
      quarters([['2025-12-31', 100]]),
      quarters([['2025-06-30', 80]]),
    );
    strictEqual(point.value, 100);
  });

  test('missing series are skipped', () => {
    strictEqual(mostRecent(undefined, null, quarters([['2026-06-30', 7]])).value, 7);
  });
});

describe('valuation on trailing accounts', () => {
  test('the trailing year joins the annual run as one more observation', () => {
    // Four flat annual years at 100, then a trailing year at 300. The median of
    // five observations moves up one step — it does not jump to the newest.
    const withTrailing = dcfPerShare({
      annualFreeCashFlow: annual(100, 100, 100, 100),
      annualTotalRevenue: annual(500, 500, 500, 500),
      annualOrdinarySharesNumber: annual(1, 1, 1, 1),
      quarterlyFreeCashFlow: quarters([
        ['2026-06-30', 75], ['2026-03-31', 75], ['2025-12-31', 75], ['2025-09-30', 75],
      ].reverse()),
    });
    strictEqual(withTrailing.basis, 'trailing');
    strictEqual(withTrailing.asOf, '2026-06-30');
  });

  test('a holed quarterly series falls back to the annual basis', () => {
    const v = dcfPerShare({
      annualFreeCashFlow: annual(100, 100, 100),
      annualTotalRevenue: annual(500, 500, 500),
      annualOrdinarySharesNumber: annual(1, 1, 1),
      quarterlyFreeCashFlow: quarters([
        ['2025-03-31', 25], ['2025-06-30', 25], ['2025-12-31', 25], ['2026-03-31', 25],
      ]),
    });
    strictEqual(v.basis, 'annual', 'a gap must not be reported as a trailing year');
  });

  test('a bank uses trailing earnings against its newest book value', () => {
    const v = residualIncomePerShare({
      annualStockholdersEquity: annual(1000, 1000),
      annualNetIncome: annual(130, 130),
      annualOrdinarySharesNumber: annual(10, 10),
      annualCashDividendsPaid: annual(-130, -130),
      // Newer book, and a trailing year of earnings well above the annual run.
      quarterlyStockholdersEquity: quarters([['2026-06-30', 1000]]),
      quarterlyNetIncome: quarters([
        ['2025-09-30', 50], ['2025-12-31', 50], ['2026-03-31', 50], ['2026-06-30', 50],
      ]),
      quarterlyCashDividendsPaid: quarters([
        ['2025-09-30', -25], ['2025-12-31', -25], ['2026-03-31', -25], ['2026-06-30', -25],
      ]),
    });
    strictEqual(v.basis, 'trailing');
    ok(Math.abs(v.roe - 0.2) < 1e-9, `ROE must come from the trailing year, got ${v.roe}`);
    ok(v.fairValue > 100, 'a 20% ROE against 13% required prices above book');
  });
});

describe('revenueSeries — growth survives Yahoo dropping total revenue', () => {
  test('operating revenue stands in when total revenue comes back empty', () => {
    const op = annual(400, 484);
    deepStrictEqual(revenueSeries({ annualTotalRevenue: [], annualOperatingRevenue: op }), op);
  });

  test('total revenue wins where Yahoo still serves it', () => {
    const total = annual(500, 600);
    deepStrictEqual(revenueSeries({ annualTotalRevenue: total, annualOperatingRevenue: annual(1, 2) }), total);
  });

  test('the DCF grows at the operating-revenue rate, not the 5% default', () => {
    const base = { annualFreeCashFlow: annual(100, 100), annualOrdinarySharesNumber: annual(10, 10) };
    const v = dcfPerShare({ ...base, annualTotalRevenue: [], annualOperatingRevenue: annual(400, 440) });
    ok(Math.abs(v.growth - 0.10) < 1e-9, `10% operating-revenue growth, got ${v.growth}`);
  });
});

describe('perShareBasics — the inputs to P/E and P/BV', () => {
  test('earnings take the trailing year; book value and shares the newest filing', () => {
    const b = perShareBasics({
      annualNetIncome: annual(50),
      quarterlyNetIncome: [
        { date: '2025-09-30', value: 20 }, { date: '2025-12-31', value: 20 },
        { date: '2026-03-31', value: 30 }, { date: '2026-06-30', value: 30 },
      ],
      annualStockholdersEquity: annual(900),
      quarterlyStockholdersEquity: [{ date: '2026-06-30', value: 1000 }],
      annualOrdinarySharesNumber: annual(10),
    });
    strictEqual(b.eps, 10);   // (20+20+30+30) / 10
    strictEqual(b.bvps, 100); // 1000 / 10, the June filing over the annual
    strictEqual(b.asOf, '2026-06-30');
  });

  test('a loss-maker keeps its book value, and its negative earnings', () => {
    const b = perShareBasics({ annualNetIncome: annual(-40), annualStockholdersEquity: annual(500), annualOrdinarySharesNumber: annual(10) });
    strictEqual(b.eps, -4);
    strictEqual(b.bvps, 50);
    strictEqual(b.dps, 0);   // earnings on file, no dividend lines: paid nothing
  });

  test('dividends per share: four clean quarters, else the last full year, as a positive amount', () => {
    const quarters = [
      { date: '2025-09-30', value: -5 }, { date: '2025-12-31', value: 0 },
      { date: '2026-03-31', value: 0 }, { date: '2026-06-30', value: -15 },
    ];
    const base = { annualNetIncome: annual(50), annualOrdinarySharesNumber: annual(10) };
    strictEqual(perShareBasics({ ...base, quarterlyCashDividendsPaid: quarters, annualCashDividendsPaid: annual(-30) }).dps, 2);
    // One payment a year leaves the quarterly series too thin: the year it is.
    strictEqual(perShareBasics({ ...base, quarterlyCashDividendsPaid: [{ date: '2026-06-30', value: -15 }], annualCashDividendsPaid: annual(-30) }).dps, 3);
    // No earnings and no dividends on file: unknown, not zero.
    strictEqual(perShareBasics({ annualStockholdersEquity: annual(500), annualOrdinarySharesNumber: annual(10) }).dps, null);
  });

  test('no share count, no per-share figures', () => {
    strictEqual(perShareBasics({ annualNetIncome: annual(50), annualStockholdersEquity: annual(500) }), null);
  });
});

describe('sectorMultiples — the median the sector trades at', () => {
  const peers = (sector, pes, pbs = pes) => pes.map((pe, i) => ({ sector, pe, pb: pbs[i] }));

  test('the median, not the mean: one near-zero earner cannot drag it', () => {
    const m = sectorMultiples(peers('Energy', [6, 8, 10, 12, 4000]));
    strictEqual(m.Energy.pe, 10);
    strictEqual(m.Energy.nPe, 5);
  });

  test('loss-makers and negative book value are left out of the median', () => {
    const rows = peers('Energy', [6, 8, 10, 12, 14]).concat([{ sector: 'Energy', pe: null, pb: -2 }]);
    const m = sectorMultiples(rows);
    strictEqual(m.Energy.pe, 10);
    strictEqual(m.Energy.nPb, 5);
  });

  test(`below ${MIN_PEERS} peers there is no benchmark`, () => {
    const m = sectorMultiples(peers('Utilities', [8, 9, 10, 11]));
    strictEqual(m.Utilities.pe, null);
    strictEqual(m.Utilities.nPe, 4);
  });
});

describe('attachSectorValues — the share at its sector multiple', () => {
  test('value is EPS × sector P/E and BVPS × sector P/BV; the gap is against the price', () => {
    const [r] = attachSectorValues([{ sector: 'Energy', price: 100, eps: 10, bvps: 50 }], { Energy: { pe: 12, pb: 1.5 } });
    strictEqual(r.peValue, 120);
    strictEqual(r.pbValue, 75);
    ok(Math.abs(r.peUpside - 0.2) < 1e-9);
    ok(Math.abs(r.pbUpside + 0.25) < 1e-9);
  });

  test('no positive earnings, no P/E value; no sector benchmark, no value at all', () => {
    const [loss, lone] = attachSectorValues([
      { sector: 'Energy', price: 100, eps: -3, bvps: 50 },
      { sector: 'Utilities', price: 100, eps: 10, bvps: 50 },
    ], { Energy: { pe: 12, pb: 1.5 }, Utilities: { pe: null, pb: null } });
    strictEqual(loss.peValue, null);
    strictEqual(loss.pbValue, 75);
    strictEqual(lone.peValue, null);
    strictEqual(lone.pbUpside, null);
  });
});

// ── Sentiment (news.js + sentiment.js) ──

// A real feed item looks like:
// <item><pubDate>Sat, 22 Aug 2026 10:00:05 +0700</pubDate><title><![CDATA[...]]></title><link>...</link></item>
const RSS_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>CNBC Indonesia Market</title>
<item>
<pubDate>Sat, 22 Aug 2026 10:00:05 +0700</pubDate>
<title><![CDATA[IHSG Ditutup Menguat 0,5% ke 7.500]]></title>
<link>https://www.cnbcindonesia.com/market/story-1</link>
</item>
<item>
<pubDate>Sat, 22 Aug 2026 09:15:00 +0700</pubDate>
<title>Rupiah &amp; Dolar AS Bergerak Variatif</title>
<link>https://www.cnbcindonesia.com/market/story-2</link>
</item>
<item>
<pubDate>Sat, 22 Aug 2026 08:00:00 +0700</pubDate>
<title><![CDATA[IHSG Anjlok 2,1% ke 7.100]]></title>
<description><![CDATA[ <img src="https://example.com/x.jpeg"/> Investor asing bukukan net sell Rp1,2 triliun di tengah kekhawatiran suku bunga&nbsp;(data BEI).]]></description>
<link>https://www.cnbcindonesia.com/market/story-2b</link>
</item>
<item>
<pubDate>Fri, 21 Aug 2026 23:00:00 +0700</pubDate>
<link>https://www.cnbcindonesia.com/market/story-3-no-title</link>
</item>
<item>
<pubDate>Fri, 21 Aug 2026 22:00:00 +0700
<title><![CDATA[Truncated item, never closed]]></title>
</channel></rss>`;

describe('parseRssItems — CNBC Indonesia market RSS', () => {
  test('extracts CDATA-wrapped titles (the normal case)', () => {
    const items = parseRssItems(RSS_FIXTURE);
    strictEqual(items[0].title, 'IHSG Ditutup Menguat 0,5% ke 7.500');
    strictEqual(items[0].link, 'https://www.cnbcindonesia.com/market/story-1');
    ok(items[0].pubDate instanceof Date && !isNaN(items[0].pubDate), 'pubDate parsed');
  });

  test('decodes HTML entities in a plain (non-CDATA) title', () => {
    const items = parseRssItems(RSS_FIXTURE);
    strictEqual(items[1].title, 'Rupiah & Dolar AS Bergerak Variatif');
  });

  test('folds <description> into title, stripping embedded markup and decoding &nbsp;', () => {
    const items = parseRssItems(RSS_FIXTURE);
    strictEqual(
      items[2].title,
      'IHSG Anjlok 2,1% ke 7.100 — Investor asing bukukan net sell Rp1,2 triliun di tengah kekhawatiran suku bunga (data BEI).'
    );
    ok(!items[2].title.includes('&nbsp;'), '&nbsp; is an HTML entity, not valid XML — must not leak through undecoded');
  });

  test('skips a malformed/truncated item instead of throwing', () => {
    // Calling this at all is the throw check — node:test fails the test if it
    // throws. The no-title item is filtered, the never-closed item never
    // matches as a block at all — only the three well-formed items survive.
    const items = parseRssItems(RSS_FIXTURE);
    strictEqual(items.length, 3);
  });

  test('empty or garbage input yields an empty list, not a throw', () => {
    strictEqual(parseRssItems('').length, 0);
    strictEqual(parseRssItems('not xml at all').length, 0);
  });
});

describe('mergeHeadlines — combining multiple news sources', () => {
  const h = (title, pubDate) => ({ title, link: `https://x/${title}`, pubDate: new Date(pubDate) });

  test('dedupes the same story covered by more than one outlet, case-insensitively', () => {
    const merged = mergeHeadlines([
      [h('IHSG Ditutup Menguat', '2026-08-23T01:00:00Z')],
      [h('ihsg ditutup menguat', '2026-08-23T01:05:00Z'), h('Rupiah Melemah', '2026-08-23T00:00:00Z')],
    ]);
    strictEqual(merged.length, 2, 'the repeated story counts once');
  });

  test('sorts newest first across all sources, not source-by-source', () => {
    const merged = mergeHeadlines([
      [h('Old from source A', '2026-08-20T00:00:00Z')],
      [h('New from source B', '2026-08-23T00:00:00Z'), h('Mid from source B', '2026-08-22T00:00:00Z')],
    ]);
    strictEqual(merged[0].title, 'New from source B');
    strictEqual(merged[1].title, 'Mid from source B');
    strictEqual(merged[2].title, 'Old from source A');
  });

  test('an empty list of lists (every source failed) yields an empty array, not a throw', () => {
    strictEqual(mergeHeadlines([]).length, 0);
  });
});

describe('wibDateString — UTC+7, no DST', () => {
  test('a UTC timestamp already past 17:00 has rolled to the next WIB day', () => {
    // 17:30 UTC + 7h = 00:30 the next calendar day in WIB.
    strictEqual(wibDateString(new Date('2026-08-21T17:30:00Z')), '2026-08-22');
  });

  test('a UTC timestamp just before the boundary is still the same WIB day', () => {
    // 16:59 UTC + 7h = 23:59 the same calendar day in WIB.
    strictEqual(wibDateString(new Date('2026-08-21T16:59:00Z')), '2026-08-21');
  });
});

describe('filterToday — headlines straddling the UTC/WIB day boundary', () => {
  test('keeps only headlines whose WIB calendar day matches, across the boundary', () => {
    const headlines = [
      { title: 'just after WIB midnight', pubDate: new Date('2026-08-21T17:30:00Z') }, // WIB 2026-08-22
      { title: 'just before WIB midnight', pubDate: new Date('2026-08-21T16:59:00Z') }, // WIB 2026-08-21
      { title: 'mid-morning WIB', pubDate: new Date('2026-08-22T03:00:00Z') }, // WIB 2026-08-22
      { title: 'no pubDate', pubDate: null },
    ];
    const kept = filterToday(headlines, '2026-08-22');
    strictEqual(kept.length, 2);
    ok(kept.every(h => h.title !== 'just before WIB midnight'));
    ok(kept.every(h => h.title !== 'no pubDate'));
  });
});

describe('parseScoreResponse — tolerant LLM reply parsing', () => {
  test('valid JSON yields the correct fields', () => {
    const v = parseScoreResponse('{"score": 42, "label": "bullish", "summary": "Markets rallied on strong earnings."}');
    strictEqual(v.score, 42);
    strictEqual(v.label, 'bullish');
    strictEqual(v.summary, 'Markets rallied on strong earnings.');
  });

  test('a score outside +/-100 is clamped', () => {
    strictEqual(parseScoreResponse('{"score": 150, "label": "x", "summary": "s"}').score, 100);
    strictEqual(parseScoreResponse('{"score": -999, "label": "x", "summary": "s"}').score, -100);
  });

  test('a non-numeric or missing score yields null', () => {
    strictEqual(parseScoreResponse('{"score": "very bullish", "label": "x", "summary": "s"}'), null);
    strictEqual(parseScoreResponse('{"label": "x", "summary": "s"}'), null);
  });

  test('JSON wrapped in prose or a ```json fence is still extracted', () => {
    const prose = `Sure, here is my assessment:\n{"score": -30, "label": "bearish", "summary": "Selloff on rate fears."}\nLet me know if you need more.`;
    strictEqual(parseScoreResponse(prose).score, -30);

    const fenced = '```json\n{"score": 15, "label": "neutral", "summary": "Mixed signals."}\n```';
    strictEqual(parseScoreResponse(fenced).score, 15);
  });

  test('pure garbage text yields null', () => {
    strictEqual(parseScoreResponse('I cannot complete this request.'), null);
    strictEqual(parseScoreResponse(''), null);
  });

  test('JSON mode can return blank content (all spaces): no reading, not a zero', () => {
    strictEqual(parseScoreResponse('      '), null);
  });

  test('events are parsed, clamped and trimmed; a reply without them still scores', () => {
    const v = parseScoreResponse(JSON.stringify({
      score: 20, label: 'bullish', summary: 's',
      events: [
        { event: 'CIO resigns amid manipulation probe', items: 21, impact: 35, why: 'removes a governance overhang' },
        { event: 'BI holds rate', items: '3', impact: 400, why: 'x' },
      ],
    }));
    deepStrictEqual(v.events[0], { event: 'CIO resigns amid manipulation probe', items: 21, impact: 35, why: 'removes a governance overhang' });
    strictEqual(v.events[1].items, 3);
    strictEqual(v.events[1].impact, 100);
    deepStrictEqual(parseScoreResponse('{"score": 5, "label": "neutral", "summary": "s"}').events, []);
  });

  test('a malformed event is dropped, not the reading; at most MAX_EVENTS kept', () => {
    const events = [{ event: '', impact: 10 }, { event: 'no impact' }, 'junk', null,
      ...Array.from({ length: 9 }, (_, i) => ({ event: `e${i}`, items: 1, impact: i }))];
    const v = parseScoreResponse(JSON.stringify({ score: 1, label: 'neutral', summary: 's', events }));
    strictEqual(v.score, 1);
    strictEqual(v.events.length, MAX_EVENTS);
    strictEqual(v.events[0].event, 'e0');
  });
});

describe('buildPrompt — beyond the tape', () => {
  const prompt = buildPrompt(Array.from({ length: 150 }, (_, i) => ({ title: `Headline ${i + 1}` })));

  test('sends a full day (150 items), not the old 60', () => {
    ok(prompt.includes('150. Headline 150'));
  });

  test('asks for JSON (required by JSON mode) with events, and sets the tape aside', () => {
    ok(/JSON/.test(prompt));
    ok(prompt.includes('"events"'));
    ok(/TAPE/.test(prompt) && /foreign net buy\/sell/.test(prompt));
  });
});

// Bars 7 days apart land in a distinct ISO week every time (a week is always
// exactly 7 days, so this holds across year boundaries too) — a convenient way
// to build an exact N-week fixture without depending on a real trading calendar.
function weeklyBars(count, closeFn, startDate = '2022-01-03') {
  const start = new Date(startDate + 'T00:00:00Z');
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(start);
    d.setUTCDate(d.getUTCDate() + i * 7);
    return { date: d.toISOString().slice(0, 10), adjClose: closeFn(i) };
  });
}

describe('weeklyCloses — ISO-week bucketing (same convention as frontend/app.js)', () => {
  test('one bar per week yields one close per week, in order', () => {
    const bars = weeklyBars(5, i => 100 + i);
    const weeks = weeklyCloses(bars);
    strictEqual(weeks.length, 5);
    strictEqual(weeks[4].close, 104);
  });

  test('multiple bars in the same ISO week collapse to the LAST close', () => {
    const bars = [
      { date: '2026-08-17', adjClose: 100 }, // Monday
      { date: '2026-08-18', adjClose: 105 },
      { date: '2026-08-19', adjClose: 98 },  // last bar of that week wins
      { date: '2026-08-24', adjClose: 110 }, // next Monday, new week
    ];
    const weeks = weeklyCloses(bars);
    strictEqual(weeks.length, 2);
    strictEqual(weeks[0].close, 98);
    strictEqual(weeks[1].close, 110);
  });
});

describe('ma200wSnapshot — distance from the 200-week average', () => {
  test('fewer than 200 weekly bars yields null (too young to have a line)', () => {
    strictEqual(ma200wSnapshot(weeklyBars(199, () => 100)), null);
  });

  test('a flat 200-week series sits exactly on its own average', () => {
    const snap = ma200wSnapshot(weeklyBars(200, () => 100));
    strictEqual(snap.price, 100);
    strictEqual(snap.ma200w, 100);
    strictEqual(snap.pctFromMa, 0);
  });

  test('the latest close pulls the reading above the trailing average', () => {
    // 199 weeks at 100, then one week at 130: ma = (199*100+130)/200 = 100.15.
    const bars = weeklyBars(200, i => (i === 199 ? 130 : 100));
    const snap = ma200wSnapshot(bars);
    strictEqual(snap.price, 130);
    strictEqual(snap.ma200w, 100.15);
    strictEqual(snap.pctFromMa, 29.8); // (130-100.15)/100.15 * 100, rounded to 1dp
  });

  test('no bars at all yields null rather than throwing', () => {
    strictEqual(ma200wSnapshot([]), null);
    strictEqual(ma200wSnapshot(null), null);
  });

  test('a suspended ticker\'s stale last bar is excluded, not read as sitting on the line', () => {
    const bars = weeklyBars(200, () => 100); // last bar dated ~2025-09-27 (200 weeks from 2022-01-03)
    const lastBarDate = bars[bars.length - 1].date;
    // Without a reference date, the last bar IS "today" — no staleness check.
    ok(ma200wSnapshot(bars) !== null);
    // Same bars, but "today" is over a year past the last trade: this ticker
    // has gone silent, not settled motionless on its average.
    strictEqual(ma200wSnapshot(bars, '2026-08-23'), null);
    // A reference date still close to the last bar is fine.
    ok(ma200wSnapshot(bars, lastBarDate) !== null);
  });
});

describe('summarizeMa200w — market-wide reading from per-ticker snapshots', () => {
  test('counts within the band and below the line', () => {
    const rows = [{ pctFromMa: 2 }, { pctFromMa: -3 }, { pctFromMa: 8 }, { pctFromMa: -1 }];
    const s = summarizeMa200w(rows, 5);
    strictEqual(s.universeCount, 4);
    strictEqual(s.pctNear, 75); // 2, -3, -1 are within +/-5; 8 is not
    strictEqual(s.pctBelow, 50); // -3 and -1 sit below their own line
  });

  test('an empty universe reads as zero, not NaN or a throw', () => {
    const s = summarizeMa200w([]);
    strictEqual(s.universeCount, 0);
    strictEqual(s.pctNear, 0);
    strictEqual(s.pctBelow, 0);
  });
});

describe('the 200-week trail, the weighted share and the IHSG series', () => {
  test('weeklyDistances: one reading per week from the 200th, the last equal to the snapshot', () => {
    const bars = weeklyBars(230, i => (i < 200 ? 100 : 100 + (i - 199) * 2));
    const d = weeklyDistances(bars);
    strictEqual(d.length, 31);                       // weeks 200..230
    strictEqual(d[0].pct, 0);                        // 200 flat weeks: on the line
    strictEqual(d[30].date, bars[229].date);         // a week is dated by its last bar
    const snap = ma200wSnapshot(bars, null, { trail: true });
    strictEqual(snap.weeks.length, TRAIL_WEEKS);
    strictEqual(snap.weeks[TRAIL_WEEKS - 1], snap.pctFromMa);
    ok(snap.weeks[0] < snap.weeks[TRAIL_WEEKS - 1]);  // rising away from the line
    strictEqual(ma200wSnapshot(bars).weeks, undefined);  // only when asked for
  });

  test('a stock with barely 200 weeks has a shorter trail, not padding', () => {
    const snap = ma200wSnapshot(weeklyBars(205, () => 100), null, { trail: true });
    strictEqual(snap.weeks.length, 6);
  });

  test('summarizeMa200w: the share of index weight above the line, members with a line only', () => {
    const rows = [{ ticker: 'BIG', pctFromMa: -10 }, { ticker: 'MID', pctFromMa: 5 }, { ticker: 'SMALL', pctFromMa: 3 }, { ticker: 'OUT', pctFromMa: 50 }];
    const s = summarizeMa200w(rows, 5, { BIG: 6, MID: 3, SMALL: 1, GONE: 9 });
    strictEqual(s.pctAboveW, 40);                    // (3 + 1) / (6 + 3 + 1)
    strictEqual(s.pctBelow, 25);                     // the count is unchanged: 1 of 4
    strictEqual(summarizeMa200w(rows).pctAboveW, null);
  });

  test('indexWeekly: [date, close, line, pct] per week, the index close as its own adjusted close', () => {
    const bars = weeklyBars(201, i => (i === 200 ? 110 : 100)).map(b => ({ date: b.date, close: b.adjClose }));
    const w = indexWeekly(bars);
    strictEqual(w.length, 2);
    deepStrictEqual(w[0], [bars[199].date, 100, 100, 0]);
    strictEqual(w[1][3], 9.9);                       // 110 against (199×100 + 110) / 200 = 100.05
  });

  test("thinWeekly: each week's last session, the recent days kept whole", () => {
    const rows = ['2026-11-02', '2026-11-03', '2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11'].map(date => ({ date }));
    deepStrictEqual(thinWeekly(rows).map(r => r.date), ['2026-11-06', '2026-11-11']);
    deepStrictEqual(thinWeekly(rows, 2).map(r => r.date), ['2026-11-06', '2026-11-10', '2026-11-11']);
  });
});

// ── Index movers (movers.js + ihsg-rules.js) ──

describe('valueOn — the figure in force on a date (share filings, float snapshots)', () => {
  const filings = [
    { date: '2024-12-31', value: 100 },
    { date: '2025-06-30', value: 120 }, // a rights issue
  ];

  test('takes the latest filing on or before the date', () => {
    strictEqual(valueOn(filings, '2025-03-01'), 100);
    strictEqual(valueOn(filings, '2025-06-30'), 120);
    strictEqual(valueOn(filings, '2026-01-01'), 120);
  });

  test('a date before the first filing takes that first filing', () => {
    strictEqual(valueOn(filings, '2023-01-01'), 100);
  });

  test('no filings yields null', () => {
    strictEqual(valueOn([], '2025-01-01'), null);
    strictEqual(valueOn(null, '2025-01-01'), null);
  });
});

describe('capWeights — the 9% single-stock cap', () => {
  const close = (a, b) => ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

  test('the excess goes to the uncapped names pro rata', () => {
    const w = capWeights([0.5, 0.3, 0.2], 0.4);
    close(w[0], 0.4);
    close(w[1], 0.36); // 0.3 + 0.1 × 0.3/0.5
    close(w[2], 0.24);
  });

  test('repeats when the hand-out pushes another name over', () => {
    // 0.6 → 0.4 hands 0.2 out; 0.35 grows to 0.525, over the cap in turn.
    const w = capWeights([0.6, 0.35, 0.05], 0.4);
    close(w[0], 0.4);
    close(w[1], 0.4);
    close(w[2], 0.2);
    close(w.reduce((a, b) => a + b, 0), 1);
  });

  test('a cap no weighting could satisfy leaves the weights alone', () => {
    const w = capWeights([0.5, 0.5], 0.09);
    strictEqual(w[0], 0.5);
  });
});

describe('computeMovers — attributing the index move', () => {
  // A two-stock index with divisor 1, so its level IS its float market cap:
  //   A: 100 shares × 50% float × 10 → 11 (+10%)   500 → 550
  //   B: 200 shares × 100% float × 5 → 4.5 (−10%)  1000 → 900
  // Index 1500 → 1450. A pushed it +50 points, B −100.
  const index = [{ date: '2026-10-01', close: 1500 }, { date: '2026-10-02', close: 1450 }];
  const tickers = [
    { ticker: 'A', bars: [{ date: '2026-10-01', close: 10 }, { date: '2026-10-02', close: 11 }], shares: [{ date: '2025-12-31', value: 100 }] },
    { ticker: 'B', bars: [{ date: '2026-10-01', close: 5 }, { date: '2026-10-02', close: 4.5 }], shares: [{ date: '2025-12-31', value: 200 }] },
  ];
  const floats = (date, f) => ({ date, floats: f });
  const opts = { floatSnapshots: [floats('2026-01-01', { A: 0.5, B: 1 })], excludedOn: () => new Set(), floatOn: () => null, weightCap: 1 };

  test('with the true weights, the points add up to the real move exactly', () => {
    const [day] = computeMovers(index, tickers, opts);
    strictEqual(day.date, '2026-10-02');
    strictEqual(day.change, -50);
    strictEqual(day.estimate, -50);
    strictEqual(day.up[0].ticker, 'A');
    strictEqual(day.up[0].pts, 50);
    strictEqual(day.up[0].pct, 10);
    strictEqual(day.down[0].ticker, 'B');
    strictEqual(day.down[0].pts, -100);
    strictEqual(day.rest, 0);
    strictEqual(day.counted, 2);
  });

  test('free float decides the weight, not full market cap', () => {
    // Full cap would weigh A at 1000 against B's 1000 and call it +75/−75.
    const [day] = computeMovers(index, tickers, { ...opts, floatSnapshots: [floats('2026-01-01', { A: 1, B: 1 })] });
    strictEqual(day.up[0].pts, 75);
    strictEqual(day.down[0].pts, -75);
  });

  test('a newer float snapshot applies from its own date, not before', () => {
    // A's float goes 50% → 100% in a snapshot dated 2026-10-01 (the weights' date).
    const later = [floats('2026-01-01', { A: 0.5, B: 1 }), floats('2026-10-01', { A: 1, B: 1 })];
    strictEqual(computeMovers(index, tickers, { ...opts, floatSnapshots: later })[0].up[0].pts, 75);
    const tooLate = [floats('2026-01-01', { A: 0.5, B: 1 }), floats('2026-10-02', { A: 1, B: 1 })];
    strictEqual(computeMovers(index, tickers, { ...opts, floatSnapshots: tooLate })[0].up[0].pts, 50);
  });

  test('sessions before the first snapshot take the earliest one', () => {
    const [day] = computeMovers(index, tickers, { ...opts, floatSnapshots: [floats('2026-12-01', { A: 0.5, B: 1 })] });
    strictEqual(day.up[0].pts, 50);
  });

  test('a code missing from a newer, partial snapshot keeps its last float', () => {
    const partial = [floats('2026-01-01', { A: 0.5, B: 1 }), floats('2026-09-01', { B: 1 })];
    strictEqual(computeMovers(index, tickers, { ...opts, floatSnapshots: partial })[0].up[0].pts, 50);
  });

  test('a code in no snapshot takes the newest snapshot\'s median', () => {
    // Median of { B: 1, C: 1, D: 0.5 } is 1: A weighs 100 × 1 × 10 = 1000, as B does.
    const [day] = computeMovers(index, tickers, { ...opts, floatSnapshots: [floats('2026-01-01', { B: 1, C: 1, D: 0.5 })] });
    strictEqual(day.up[0].pts, 75);
  });

  test('a dated float correction overrides the table from its own date', () => {
    // A's correct float is 100%, not the table's 50%: weights 1000 vs 1000.
    const [day] = computeMovers(index, tickers, { ...opts, floatOn: (t, d) => (t === 'A' && d >= '2026-10-01' ? 1 : null) });
    strictEqual(day.up[0].pts, 75);
    const [before] = computeMovers(index, tickers, { ...opts, floatOn: (t, d) => (t === 'A' && d >= '2026-10-02' ? 1 : null) });
    strictEqual(before.up[0].pts, 50); // weights are set at the PREVIOUS close (10-01): not yet in force
  });

  test('an HSC stock counts for nothing from its effective date', () => {
    const [day] = computeMovers(index, tickers, { ...opts, excludedOn: d => new Set(d >= '2026-10-02' ? ['B'] : []) });
    strictEqual(day.counted, 1);
    strictEqual(day.down.length, 0);
    strictEqual(day.up[0].ticker, 'A');
    strictEqual(day.up[0].pts, 150); // A is the whole index now: 1500 × 100% × +10%
  });

  test('a halted stock keeps its last close: in the weights, moving nothing', () => {
    const halted = [tickers[0], { ...tickers[1], bars: [tickers[1].bars[0]] }];
    const [day] = computeMovers(index, halted, opts);
    strictEqual(day.counted, 2);
    strictEqual(day.estimate, 50); // only A moved; B still holds two-thirds of the weight
    strictEqual(day.down.length, 0);
  });

  test('a close older than 30 days is not carried forward', () => {
    const idx = [{ date: '2026-10-01', close: 1500 }, { date: '2026-11-15', close: 1500 }];
    const stale = [{ ticker: 'A', bars: [{ date: '2026-08-01', close: 10 }], shares: [{ date: '2025-12-31', value: 100 }] }];
    strictEqual(computeMovers(idx, stale, opts).length, 0);
  });

  test('a ticker without a share count is left out, not guessed', () => {
    const [day] = computeMovers(index, [tickers[0], { ...tickers[1], shares: [] }], opts);
    strictEqual(day.counted, 1);
  });

  test('keeps only the last `sessions`, oldest first, with at most perSide a side', () => {
    const many = Array.from({ length: 6 }, (_, i) => ({
      ticker: 'T' + i,
      bars: index.map((b, k) => ({ date: b.date, close: k ? 10 + i : 10 })),
      shares: [{ date: '2025-01-01', value: 100 }],
    }));
    const longIndex = [{ date: '2026-09-30', close: 1500 }, ...index];
    const days = computeMovers(longIndex, many, { ...opts, sessions: 1, perSide: 2, floatSnapshots: [floats('2025-01-01', {})] });
    strictEqual(days.length, 1);
    strictEqual(days[0].date, '2026-10-02');
    strictEqual(days[0].up.length, 2);
    strictEqual(days[0].up[0].ticker, 'T5');
    // Shown + rest always adds back to the estimate.
    const shown = days[0].up.reduce((s, m) => s + m.pts, 0);
    ok(Math.abs(shown + days[0].rest - days[0].estimate) < 0.02);
  });
});

describe('moversHistoryStart — how much history the estimate needs', () => {
  test('the session before the window, less the 30-day carry-forward', () => {
    const bars = ['2026-10-01', '2026-10-02', '2026-10-05'].map(date => ({ date, close: 1 }));
    strictEqual(moversHistoryStart(bars, 1), '2026-09-02'); // 2026-10-02 − 30 days
    strictEqual(moversHistoryStart([], 1), null);
  });
});

describe('hscExcludedOn — IHSG membership by date', () => {
  test('nothing is excluded before the first review takes effect', () => {
    strictEqual(hscExcludedOn('2026-10-30').size, 0);
  });

  test('BREN, DSSA and BYAN leave the index on 2026-11-02', () => {
    const out = hscExcludedOn('2026-11-02');
    ok(out.has('BREN') && out.has('DSSA') && out.has('BYAN'));
    ok(!out.has('BBCA'));
  });

  test('the 13 Nov list adds 302 codes and keeps all 81 earlier ones', () => {
    const before = hscExcludedOn('2026-11-12');
    const after = hscExcludedOn('2026-11-13');
    strictEqual(before.size, 81);
    strictEqual(after.size, 383);
    for (const code of before) ok(after.has(code), code);
    ok(!before.has('BRIS') && after.has('BRIS') && after.has('PANI'));
    ok(!after.has('BBCA') && !after.has('BBRI'));
  });

  test('a later review replaces the list rather than adding to it', () => {
    const schedule = [{ from: '2026-11-02', tickers: ['X', 'Y'] }, { from: '2027-02-01', tickers: ['Y'] }];
    strictEqual(hscExcludedOn('2026-12-01', schedule).has('X'), true);
    strictEqual(hscExcludedOn('2027-02-01', schedule).has('X'), false);
  });

  test('the schedule is in date order with no duplicate codes', () => {
    for (let i = 1; i < HSC_SCHEDULE.length; i++) ok(HSC_SCHEDULE[i - 1].from < HSC_SCHEDULE[i].from);
    for (const { tickers } of HSC_SCHEDULE) strictEqual(new Set(tickers).size, tickers.length);
  });
});

describe('floatOverrideOn — dated free-float corrections', () => {
  test('applies from its date, falls back to the table before the first entry', () => {
    const overrides = { X: [{ from: '2026-01-01', ratio: 0.1 }, { from: '2026-06-08', ratio: 0.25 }] };
    strictEqual(floatOverrideOn('X', '2025-12-31', overrides), null);
    strictEqual(floatOverrideOn('X', '2026-03-01', overrides), 0.1);
    strictEqual(floatOverrideOn('X', '2026-06-08', overrides), 0.25);
    strictEqual(floatOverrideOn('Y', '2026-06-08', overrides), null);
  });

  test('TPIA carries its June 2026 sell-down', () => {
    strictEqual(floatOverrideOn('TPIA', '2026-03-06'), 0.109);
    strictEqual(floatOverrideOn('TPIA', '2026-10-01'), 0.257);
  });

  test('a null step hands the code back to the snapshots', () => {
    const overrides = { X: [{ from: '2026-01-01', ratio: 0.1 }, { from: '2026-12-01', ratio: null }] };
    strictEqual(floatOverrideOn('X', '2026-06-01', overrides), 0.1);
    strictEqual(floatOverrideOn('X', '2026-12-01', overrides), null);
  });

  test('every correction is in date order and a ratio in (0, 1], or null', () => {
    for (const entries of Object.values(FLOAT_OVERRIDES)) {
      for (let i = 0; i < entries.length; i++) {
        ok(entries[i].ratio === null || (entries[i].ratio > 0 && entries[i].ratio <= 1));
        if (i) ok(entries[i - 1].from < entries[i].from);
      }
    }
  });
});

describe('parseStat — reading a stockanalysis statistics page', () => {
  const html = 'x{id:"sharesout",title:"Shares Outstanding",value:"122.84B",hover:"122,841,751,300"},' +
    '{id:"float",title:"Float",value:"48.61B",hover:"48,610,141,397"},{id:"shortFloat",title:"Short % of Float",value:"n/a",hover:"n/a"}';

  test('reads the unabbreviated figure', () => {
    strictEqual(parseStat(html, 'float'), 48610141397);
    strictEqual(parseStat(html, 'sharesout'), 122841751300);
  });

  test('n/a or a missing statistic is null, not 0', () => {
    strictEqual(parseStat(html, 'shortFloat'), null);
    strictEqual(parseStat(html, 'employees'), null);
  });
});

describe('buildFloatSnapshot — one run of the monthly job', () => {
  const run = (codes, ratios) => buildFloatSnapshot(codes, { fetchRatio: async c => ratios[c] ?? null, delayMs: 0 });

  test('rounds to 0.1%, caps at 100%, and skips codes without a figure', async () => {
    const snap = await run(['A', 'B', 'C'], { A: 0.39571, B: 1.2 });
    strictEqual(snap.floats.A, 0.396);
    strictEqual(snap.floats.B, 1);
    ok(!('C' in snap.floats));
    strictEqual(snap.count, 2);
    strictEqual(snap.attempted, 3);
  });

  test('a code whose fetch throws is skipped, not fatal', async () => {
    const snap = await buildFloatSnapshot(['A', 'B'], {
      fetchRatio: async c => { if (c === 'A') throw new Error('timeout'); return 0.5; },
      delayMs: 0,
    });
    strictEqual(snap.count, 1);
  });

  test('too few answers is not worth storing — a blocked run must not become a snapshot', async () => {
    const codes = Array.from({ length: 10 }, (_, i) => 'T' + i);
    const ratios = Object.fromEntries(codes.slice(0, Math.ceil(MIN_COVERAGE * 10) - 1).map(c => [c, 0.3]));
    strictEqual((await run(codes, ratios)).usable, false);
    ratios[codes[9]] = 0.3;
    strictEqual((await run(codes, ratios)).usable, true);
    strictEqual((await run([], {})).usable, false);
  });
});

describe('aggregateMovers — a date range', () => {
  // Three sessions of a two-stock index. The IHSG closes 1000 → 1010 → 990 → 1005.
  const days = [
    { date: '2026-10-01', close: 1010, change: 10, pct: 1, estimate: 10, counted: 2, m: { A: [8, 2], B: [2, 1] } },
    { date: '2026-10-02', close: 990, change: -20, pct: -1.98, estimate: -21, counted: 2, m: { A: [-15, -3], B: [-6, -2] } },
    { date: '2026-10-05', close: 1005, change: 15, pct: 1.52, estimate: 15, counted: 2, m: { A: [12, 2.5], B: [3, 1] } },
  ];

  test('points add across sessions; the real move telescopes from the close before the first', () => {
    const r = aggregateMovers(days, '2026-10-01', '2026-10-05');
    strictEqual(r.sessions, 3);
    strictEqual(r.change, 5);   // 1005 − 1000
    strictEqual(r.pct, 0.5);
    strictEqual(r.estimate, 4); // 10 − 21 + 15
    strictEqual(r.up[0].ticker, 'A');
    strictEqual(r.up[0].pts, 5);
    strictEqual(r.down[0].ticker, 'B');
    strictEqual(r.down[0].pts, -1);
    strictEqual(r.rest, 0);
  });

  test('a stock\'s own move compounds over the range', () => {
    const r = aggregateMovers(days, '2026-10-01', '2026-10-05');
    strictEqual(r.up[0].pct, 1.41); // 1.02 × 0.97 × 1.025 − 1
  });

  test('only sessions inside the range count, and the range reports its actual sessions', () => {
    const r = aggregateMovers(days, '2026-09-28', '2026-10-03'); // a weekend at each end
    strictEqual(r.from, '2026-10-01');
    strictEqual(r.to, '2026-10-02');
    strictEqual(r.sessions, 2);
    strictEqual(r.change, -10); // 990 − 1000
  });

  test('one date is a range of one session', () => {
    const r = aggregateMovers(days, '2026-10-02', '2026-10-02');
    strictEqual(r.change, -20);
    strictEqual(r.down[0].ticker, 'A');
    strictEqual(r.down[0].pct, -3);
  });

  test('no session in range is null, not an empty result', () => {
    strictEqual(aggregateMovers(days, '2026-11-01', '2026-11-30'), null);
  });

  test('one session of computeMovers reads the same as its own top five', () => {
    const index = [{ date: '2026-10-01', close: 1500 }, { date: '2026-10-02', close: 1450 }];
    const tickers = [
      { ticker: 'A', bars: [{ date: '2026-10-01', close: 10 }, { date: '2026-10-02', close: 11 }], shares: [{ date: '2025-12-31', value: 100 }] },
      { ticker: 'B', bars: [{ date: '2026-10-01', close: 5 }, { date: '2026-10-02', close: 4.5 }], shares: [{ date: '2025-12-31', value: 200 }] },
    ];
    const [day] = computeMovers(index, tickers, {
      floatSnapshots: [{ date: '2026-01-01', floats: { A: 0.5, B: 1 } }], excludedOn: () => new Set(), floatOn: () => null, weightCap: 1,
    });
    const r = aggregateMovers([day], day.date, day.date, 5);
    strictEqual(r.change, day.change);
    strictEqual(r.pct, day.pct);
    strictEqual(JSON.stringify(r.up), JSON.stringify(day.up));
    strictEqual(JSON.stringify(r.down), JSON.stringify(day.down));
  });
});

describe('parseRange and monthsSpanned — reading a range request', () => {
  test('accepts real dates, and puts a reversed pair in order', () => {
    strictEqual(JSON.stringify(parseRange('2026-03-31', '2026-01-02')), '{"from":"2026-01-02","to":"2026-03-31"}');
  });

  test('rejects anything that is not a real YYYY-MM-DD date', () => {
    strictEqual(parseRange('2026-13-01', '2026-01-01'), null);
    strictEqual(parseRange('2026-02-30', '2026-03-01'), null);
    strictEqual(parseRange('yesterday', '2026-03-01'), null);
  });

  test('lists every month a range touches, across a year end', () => {
    strictEqual(monthsSpanned('2025-11-15', '2026-02-03').join(), '2025-11,2025-12,2026-01,2026-02');
    strictEqual(monthsSpanned('2026-05-01', '2026-05-31').join(), '2026-05');
  });
});

describe('computeMovers — weights and sector totals (heatmap, rotation map)', () => {
  // Same two-stock index as above: A is 500 of 1500 going in, B 1000.
  const index = [{ date: '2026-10-01', close: 1500 }, { date: '2026-10-02', close: 1450 }];
  const tickers = [
    { ticker: 'A', bars: [{ date: '2026-10-01', close: 10 }, { date: '2026-10-02', close: 11 }], shares: [{ date: '2025-12-31', value: 100 }] },
    { ticker: 'B', bars: [{ date: '2026-10-01', close: 5 }, { date: '2026-10-02', close: 4.5 }], shares: [{ date: '2025-12-31', value: 200 }] },
  ];
  const opts = { floatSnapshots: [{ date: '2026-01-01', floats: { A: 0.5, B: 1 } }], excludedOn: () => new Set(), floatOn: () => null, weightCap: 1 };

  test('each stock carries its weight going in, in basis points', () => {
    const [day] = computeMovers(index, tickers, opts);
    strictEqual(day.m.A[2], 3333.33);
    strictEqual(day.m.B[2], 6666.67);
  });

  test('a heavyweight that sat still stays in m — the heatmap needs it', () => {
    const flat = [tickers[0], { ...tickers[1], bars: [{ date: '2026-10-01', close: 5 }, { date: '2026-10-02', close: 5 }] }];
    const [day] = computeMovers(index, flat, opts);
    strictEqual(day.m.B[0], 0);
    ok(day.m.B[2] > 1);
  });

  test('no sector map, no sector totals', () => {
    strictEqual(computeMovers(index, tickers, opts)[0].sectors, undefined);
  });

  test("sector totals add up, and a sector's own return is pts / (close × weight)", () => {
    const [day] = computeMovers(index, tickers, { ...opts, sectorOf: { A: 'Financial Services' } });
    strictEqual(day.sectors['Financial Services'][0], 3333.33);
    strictEqual(day.sectors['Financial Services'][1], 50);
    strictEqual(day.sectors.Other[1], -100); // B has no known sector
    const [bp, pts] = day.sectors['Financial Services'];
    strictEqual(Math.round(pts / (1500 * bp / 1e4) * 1000) / 1000, 0.1); // A rose 10%
  });

  test('aggregateMovers still reads the first two fields only', () => {
    const days = computeMovers(index, tickers, opts);
    const r = aggregateMovers(days, '2026-10-02', '2026-10-02');
    strictEqual(r.up[0].pts, 50);
    strictEqual(r.down[0].pct, -10);
  });
});

describe('aggregateSession — every stock over a date range, for the map', () => {
  const days = [
    { date: '2026-10-01', close: 101, change: 1, estimate: 0.9, m: { A: [1, 10, 500], B: [-0.5, -2, 300] } },
    { date: '2026-10-02', close: 103, change: 2, estimate: 2.1, m: { A: [2, 10, 520], C: [0.1, 1, 50] } },
    { date: '2026-10-05', close: 99, change: -4, estimate: -3.8, m: { A: [-1, -5, 540] } },
  ];
  test('adds points, compounds the move, weighs by the first session, telescopes the real move', () => {
    const r = aggregateSession(days, '2026-10-01', '2026-10-02');
    strictEqual(`${r.from} ${r.to} ${r.sessions} ${r.change} ${r.estimate}`, '2026-10-01 2026-10-02 2 3 3');
    const a = r.stocks.find(s => s[0] === 'A');
    strictEqual(a.join(), 'A,3,21,500'); // 1.1 × 1.1
    strictEqual(r.stocks[0][0], 'A');    // biggest weight first
    strictEqual(r.stocks.find(s => s[0] === 'C')[3], 50); // first session it has
  });
  test('null when no session falls in the range', () => {
    strictEqual(aggregateSession(days, '2026-10-03', '2026-10-04'), null);
  });
});

describe('session ledger — top lists over a session or a range', () => {
  const d = n => `2026-10-${String(n).padStart(2, '0')}`;
  const bars = (closes, volumes, start = 1) => closes.map((c, i) => ({ date: d(start + i), close: c, volume: volumes[i] ?? 100 }));
  const sessions = [1, 2, 3, 4, 5].map(d);
  const build = add => { const l = createLedger(sessions); add(l); return l.result(); };
  const rank = (days, from, to, n) => {
    const sp = ledgerSpan(sessions, from, to);
    return rankLedger(days.get(sp.base), days.get(sp.to), { baseDate: sp.base, n });
  };

  test('one session ranks each list, biggest first, capped at n', () => {
    const days = build(l => {
      l.add('UP10', bars([100, 110], [0, 1000]));
      l.add('UP20', bars([100, 120], [0, 10]));
      l.add('UP5', bars([100, 105], [0, 5000]));
      l.add('DN30', bars([100, 70], [0, 1]));
    });
    const top = rank(days, d(2), d(2), 2);
    strictEqual(top.gain.map(r => r[0]).join(), 'UP20,UP10');
    strictEqual(top.lose.map(r => r[0]).join(), 'DN30');
    strictEqual(top.volume.map(r => r[0]).join(), 'UP5,UP10');
    strictEqual(top.value[0][3], 525000); // 105 × 5000
    strictEqual(top.gain[0][2], 20);
  });

  test('a range compounds the price and sums volume and value', () => {
    const days = build(l => l.add('A', bars([100, 110, 121, 133.1], [5, 1, 2, 3])));
    const [row] = rank(days, d(2), d(4)).gain;
    strictEqual(row[2], 33.1);              // 100 → 133.1
    strictEqual(row[4], 6);                 // the base session's 5 is not in it
    strictEqual(row[3], 110 + 242 + 399);   // close × volume, summed
  });

  test('a stock that steadily beats one-day leaders tops the range', () => {
    const days = build(l => {
      l.add('STEADY', bars([100, 104, 108.16, 112.49, 116.99], [1, 1, 1, 1, 1]));
      l.add('SPIKE', bars([100, 115, 100, 100, 100], [1, 1, 1, 1, 1]));
    });
    strictEqual(rank(days, d(2), d(2), 1).gain[0][0], 'SPIKE');
    strictEqual(rank(days, d(2), d(5), 1).gain[0][0], 'STEADY');
  });

  test('a stock that did not trade in the range is in no list', () => {
    const days = build(l => l.add('HALT', bars([100, 150, 150], [100, 0, 0])));
    const top = rank(days, d(2), d(3));
    strictEqual(top.gain.length + top.value.length, 0);
  });

  test('no price move from a stale start, but its trading still counts', () => {
    const l = createLedger(['2026-03-01', '2026-03-02']);
    l.add('SUSP', [{ date: '2026-01-02', close: 100, volume: 10 }, { date: '2026-03-02', close: 170, volume: 10 }]);
    const days = l.result();
    const top = rankLedger(days.get('2026-03-01'), days.get('2026-03-02'), { baseDate: '2026-03-01' });
    strictEqual(top.gain.length, 0);
    strictEqual(top.volume[0][2], null);
    strictEqual(top.volume[0][4], 10);
  });

  test('a new listing has volume and value, no price move', () => {
    const days = build(l => l.add('IPO', bars([500, 600], [1000, 800], 3)));
    const top = rank(days, d(2), d(4));
    strictEqual(top.gain.length, 0);
    strictEqual(top.volume[0][4], 1800);
  });

  test('ledgerMoves: every live close-to-close move, even with no trading in between', () => {
    const days = build(l => {
      l.add('A', bars([100, 110, 121], [1, 0, 0]));
      l.add('IPO', bars([500, 600], [1, 1], 3));
    });
    const moves = ledgerMoves(days.get(d(1)), days.get(d(3)), { baseDate: d(1) });
    strictEqual(JSON.stringify(moves), '{"A":21}');
  });

  test('ledgerSpan snaps to sessions and keeps the first one as a baseline', () => {
    const dates = [d(1), d(2), d(5), d(6)];
    strictEqual(JSON.stringify(ledgerSpan(dates, d(3), d(4))), 'null'); // a weekend
    const sp = ledgerSpan(dates, d(3), d(9));
    strictEqual(`${sp.base} ${sp.from} ${sp.to} ${sp.sessions}`, `${d(2)} ${d(5)} ${d(6)} 2`);
    const early = ledgerSpan(dates, '2026-09-01', d(2));
    strictEqual(`${early.base} ${early.from} ${early.sessions}`, `${d(1)} ${d(2)} 1`);
  });

  test('a stock whose last bar is before the window is left out', () => {
    const days = build(l => l.add('GONE', [{ date: '2026-09-20', close: 50, volume: 9 }]));
    strictEqual(Object.keys(days.get(d(5))).length, 0);
  });
});

describe('LPM — reproduced Liquidity Pressure Model', () => {
  const close = (a, b, tol, msg) => ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

  test('percentile is linear-interpolated (numpy default)', () => {
    close(percentile([1, 2, 3, 4], 75), 3.25, 1e-12, 'p75 of 1..4');
    close(percentile([10], 75), 10, 0, 'single value');
    close(percentile([5, 1, 3], 50), 3, 0, 'unsorted input');
  });

  test('a side qualifies at the cut-off exactly; none qualifying gives 0', () => {
    const sides = [{ lots: 100, trades: 2 }, { lots: 30, trades: 1 }, { lots: 9, trades: 1 }];
    strictEqual(pooledAverage(sides, 30), 130 / 3);   // 50 and 30 qualify, 9 does not
    strictEqual(pooledAverage(sides, 51), 0);
    strictEqual(pooledAverage([{ lots: 5, trades: 0 }], 0), 0); // no trades, never counted
  });

  test('change = k × close × (buyAvg − sellAvg)', () => {
    const d = lpmDay({ k: 2, close: 100, window: [10, 10, 10, 10], buy: [{ lots: 40, trades: 2 }], sell: [{ lots: 15, trades: 1 }, { lots: 5, trades: 1 }] });
    strictEqual(d.cutoff, 10);
    strictEqual(d.buyAvg, 20);
    strictEqual(d.sellAvg, 15);   // only the 15-lot ticket clears 10
    strictEqual(d.change, 2 * 100 * 5);
  });

  test('corporate action: window days before the ex-date are un-adjusted, only once the day is on/after it', () => {
    const days = [{ date: '2026-07-14', lots: 1000, trades: 10 }, { date: '2026-07-15', lots: 1000, trades: 10 }, { date: '2026-07-16', lots: 500, trades: 10 }];
    const act = [{ date: '2026-07-16', ratio: 5 }];
    strictEqual(windowLotsPerTrade(days, '2026-07-16', act).join(), '20,20,50');
    strictEqual(windowLotsPerTrade(days.slice(0, 2), '2026-07-15', act).join(), '100,100');
  });

  test('new listing: the listing day never enters the window', () => {
    const days = [
      { date: '2026-07-07', close: 100, lots: 90000, trades: 100 },   // listing day: huge tickets
      { date: '2026-07-08', close: 110, lots: 2000, trades: 100 },
    ];
    const summaries = { '2026-07-08': { buy: [{ lots: 60, trades: 2 }], sell: [{ lots: 10, trades: 1 }] } };
    const s = lpmSeries({ days, summaries, startIndex: 1 });
    strictEqual(s.length, 1);
    strictEqual(s[0].cutoff, 20);               // day 1 alone, not the listing day's 900
    strictEqual(s[0].change, 110 * (30 - 0));   // the 10-lot sell side is below 20
  });

  test('real day: BBCA 2026-11-11 reproduces Bandar Metrics\' published change', () => {
    const fx = JSON.parse(readFileSync(new URL('./fixtures/lpm-bbca-2026-11-11.json', import.meta.url)));
    const window = windowLotsPerTrade(fx.window, fx.date);
    strictEqual(window.length, 200);
    const d = lpmDay({ k: LPM_CONSTANTS.BBCA, close: fx.close, window, buy: fx.buy, sell: fx.sell });
    close(d.change, fx.bandarMetricsChange, Math.abs(fx.bandarMetricsChange) * 1e-5, 'BBCA change');
    close(constantFromDay({ actualChange: fx.bandarMetricsChange, ...d, close: fx.close }), LPM_CONSTANTS.BBCA, LPM_CONSTANTS.BBCA * 1e-5, 'k read back');
  });

  test('constants and actions are well-formed', () => {
    ok(Object.keys(LPM_CONSTANTS).length >= 186);
    for (const [code, k] of Object.entries(LPM_CONSTANTS)) ok(/^[A-Z]{4}$/.test(code) && k > 0.01 && k < 100, `${code} ${k}`);
    for (const [code, acts] of Object.entries(LPM_ACTIONS)) {
      ok(code in LPM_CONSTANTS, `${code} has a constant`);
      for (const a of acts) ok(/^\d{4}-\d{2}-\d{2}$/.test(a.date) && a.ratio > 1, `${code} ${a.date}`);
    }
  });
});

describe('Bandarmology — per-stock readings', () => {
  test('volume rotation: total lots over half the net lots that changed hands between brokers', () => {
    // A buys 100 from B: all of it is one-way flow → rotation 1.
    strictEqual(volumeRotation([{ broker: 'A', lots: 100 }], [{ broker: 'B', lots: 100 }]), 1);
    // A and B each buy 50 and sell 50: pure churn, nothing net → no reading.
    strictEqual(volumeRotation([{ broker: 'A', lots: 50 }, { broker: 'B', lots: 50 }], [{ broker: 'A', lots: 50 }, { broker: 'B', lots: 50 }]), null);
    // 100 traded, A nets +20, B nets −20 → 100 / 20 = 5.
    strictEqual(volumeRotation([{ broker: 'A', lots: 60 }, { broker: 'B', lots: 40 }], [{ broker: 'A', lots: 40 }, { broker: 'B', lots: 60 }]), 5);
  });

  test('intensity is shares over trades to the fourth; no trades gives no reading', () => {
    strictEqual(intensity(10, 10), 1000 / 1e4);
    strictEqual(intensity(10, 0), null);
  });

  test('z-scores need enough history and use it, not more', () => {
    strictEqual(lastZ(Array(59).fill(1)), null);
    const flat = Array(100).fill(0).map((_, i) => i % 2);      // 0,1,0,1…
    ok(Math.abs(lastZ(flat) - 0.995) < 0.01);                    // last value 1 against mean 0.5, sd ~0.5025
    const line = Array.from({ length: 200 }, (_, i) => i * 3);  // constant daily change → zero volatility
    strictEqual(changeZ(line), null);
  });

  test('buildStock: LPM and foreign flow start at zero on the first broker-summary day', () => {
    const days = Array.from({ length: 30 }, (_, i) => ({
      date: `2026-01-${String(i + 1).padStart(2, '0')}`, close: 100 + i, lots: 1000, trades: 100, value: 1e10, netForeign: 5,
    }));
    const summaries = {};
    for (const d of days.slice(-5)) summaries[d.date] = { buy: [{ broker: 'A', lots: 300, trades: 10 }], sell: [{ broker: 'B', lots: 300, trades: 30 }] };
    const { row, series } = buildStock({ code: 'TEST', days, summaries });
    strictEqual(series.length, 5);
    strictEqual(series[0].flow, 5);                       // its own day only
    strictEqual(series[0].lpmChange, series[0].close * (30 - 10)); // cut-off 10: buy 30/ticket qualifies, sell 10/ticket too
    strictEqual(series[4].lpm, series.reduce((t, s) => t + s.lpmChange, 0));
    strictEqual(row.code, 'TEST');
    strictEqual(row.date, days[29].date);
    strictEqual(row.lpm20z, null);                        // 5 sessions is not enough history
  });
});

describe('foreign flow — stored per session, added up over any span', () => {
  const day = (date, close, netForeign) => ({ date, close, netForeign });
  const months = foreignMonths([
    { code: 'AAAA', days: [day('2026-01-30', 100, 10e6), day('2026-02-02', 110, 20e6), day('2026-02-03', 121, -5e6)] },
    { code: 'BBBB', days: [day('2025-12-01', 50, -30e6), day('2026-02-03', 40, -10e6)] }, // a long halt before February
    { code: 'CCCC', days: [day('2026-01-30', 10, 0), day('2026-02-02', 10, 0)] },
  ]);
  const all = Object.assign({}, ...Object.values(months));

  test('one item per month, net in Rp millions beside the close', () => {
    strictEqual(Object.keys(months).sort().join(), '2025-12,2026-01,2026-02');
    strictEqual(JSON.stringify(months['2026-02']['2026-02-03']), JSON.stringify({ AAAA: [-5, 121], BBBB: [-10, 40] }));
  });

  test('a span adds each stock up and measures its price from the close before', () => {
    const f = foreignSpan(all, '2026-02-01', '2026-02-28');
    strictEqual(f.from, '2026-02-02');
    strictEqual(f.to, '2026-02-03');
    strictEqual(f.sessions, 2);
    strictEqual(f.net, 5e6);                                   // 20 − 5 − 10
    strictEqual(f.stocks, 3);                                  // CCCC traded, with no net
    strictEqual(JSON.stringify(f.buy), JSON.stringify([['AAAA', 15e6, 0.21]]));
    strictEqual(JSON.stringify(f.sell), JSON.stringify([['BBBB', -10e6, null]])); // its last close is 64 days old
  });

  test('one session reads alone; a span with no session answers null', () => {
    const f = foreignSpan(all, '2026-02-03', '2026-02-03');
    strictEqual(f.net, -15e6);
    strictEqual(JSON.stringify(f.buy), '[]');
    strictEqual(foreignSpan(all, '2026-03-01', '2026-03-31'), null);
  });
});

// ── CDN cache (lib/cdn.js) ──
import { invalidateApiCache, CACHE_DAY, CACHE_SHORT } from './lib/cdn.js';

describe('CDN cache', () => {
  test('without a distribution id, clearing is a logged no-op that never throws', async () => {
    const saved = process.env.CLOUDFRONT_DISTRIBUTION_ID;
    delete process.env.CLOUDFRONT_DISTRIBUTION_ID;
    try {
      strictEqual(await invalidateApiCache('test'), false);
    } finally {
      if (saved !== undefined) process.env.CLOUDFRONT_DISTRIBUTION_ID = saved;
    }
  });

  test('a day at the edge, a minute in the browser; empty answers stay short', () => {
    ok(CACHE_DAY.includes('s-maxage=86400') && CACHE_DAY.includes('max-age=60'));
    ok(!CACHE_SHORT.includes('s-maxage') && CACHE_SHORT.includes('max-age=300'));
  });
});

describe('indexValuation — the IHSG priced as one company', () => {
  // Two banks and a miner, weights going into the session; no moves unless set.
  const stocks = [
    ['AAAA', 0, 0, 6000, 'Financial Services'],
    ['BBBB', 0, 0, 3000, 'Financial Services'],
    ['CCCC', 0, 0, 1000, 'Basic Materials'],
  ];
  const multiples = [
    { ticker: 'AAAA', price: 100, eps: 10, bvps: 50 },   // P/E 10, P/BV 2
    { ticker: 'BBBB', price: 100, eps: 5, bvps: 100 },   // P/E 20, P/BV 1
    { ticker: 'CCCC', price: 100, eps: -10, bvps: 100 }, // a loss-maker
  ];
  const rows = [
    { ticker: 'AAAA', price: 100, fairValue: 150 },
    { ticker: 'BBBB', price: 100, fairValue: -40 },      // debt outweighs it
  ];

  test('P/E and P/BV are market value over earnings (book), not an average of ratios', () => {
    const ix = indexValuation({ date: '2026-12-08', close: 5000, stocks, rows, multiples });
    // Earnings yield 0.6×0.10 + 0.3×0.05 + 0.1×(−0.10) = 0.065 → P/E 1/0.065
    strictEqual(ix.pe, Math.round(100 / 0.065) / 100);
    // Book yield 0.6×0.5 + 0.3×1 + 0.1×1 = 0.7 → P/BV 1/0.7
    strictEqual(ix.pb, Math.round(100 / 0.7) / 100);
    strictEqual(ix.lossShare, 0.1);
    deepStrictEqual(ix.coverage, { earnings: 1, book: 1, dividends: 0, worth: 0.9 });
    strictEqual(ix.dividendYield, null);  // no dividends on file at all
  });

  test('worth floors a negative estimate at zero and rests only on covered weight', () => {
    const ix = indexValuation({ date: '2026-12-08', close: 5000, stocks, rows, multiples });
    // (0.6 × 1.5 + 0.3 × 0) / 0.9 = 1.0
    strictEqual(ix.worthRatio, 1);
    strictEqual(ix.worth, 5000);
    // AAAA is the only one trading below its estimate: 0.6 of the 0.9 covered.
    strictEqual(ix.belowWorth, Math.round(0.6 / 0.9 * 1e4) / 1e4);
  });

  test('weights roll forward to the close by each stock\'s move', () => {
    const moved = [['AAAA', 0, 100, 5000, 'X'], ['BBBB', 0, 0, 5000, 'X']]; // AAAA doubled
    const ix = indexValuation({ date: 'd', close: 1, stocks: moved, rows: [], multiples: [
      { ticker: 'AAAA', price: 100, eps: 10, bvps: null }, { ticker: 'BBBB', price: 100, eps: 5, bvps: null },
    ] });
    // Weights 2/3 and 1/3: yield 2/3×0.10 + 1/3×0.05 = 0.0833 → P/E 12
    strictEqual(ix.pe, 12);
    deepStrictEqual(ix.weights, { AAAA: 66.667, BBBB: 33.333 });
    strictEqual(ix.pb, null);
    strictEqual(ix.worthRatio, null);
    strictEqual(ix.worth, null);
  });

  test('sectors carry their own figures and share of the index, largest first', () => {
    const ix = indexValuation({ date: '2026-12-08', close: 5000, stocks, rows, multiples });
    deepStrictEqual(ix.sectors.map(s => [s.sector, s.weight]), [['Financial Services', 0.9], ['Basic Materials', 0.1]]);
    const fin = ix.sectors[0];
    strictEqual(fin.pe, Math.round(100 * 0.9 / 0.075) / 100);   // 0.6×0.1 + 0.3×0.05 = 0.075 over 0.9
    // The miner's earnings net to a loss: no P/E, rather than a negative one.
    strictEqual(ix.sectors[1].pe, null);
    strictEqual(ix.sectors[1].pb, 1);
  });

  test('a company with no figures is left out of coverage, never counted as zero', () => {
    const ix = indexValuation({ date: 'd', close: 1, stocks: [...stocks, ['DDDD', 0, 0, 10000, null]], rows, multiples });
    strictEqual(ix.coverage.earnings, 0.5);
    strictEqual(ix.pe, Math.round(100 / 0.065) / 100);
    strictEqual(indexValuation({ date: 'd', close: 1, stocks: [], rows, multiples }), null);
  });
});

describe('dividend yield — sector median and the index', () => {
  test('the sector median is over the companies that pay', () => {
    const rows = [0.02, 0.04, 0.05, 0.06, 0.08].map(dy => ({ sector: 'Energy', pe: 5, pb: 1, dy }))
      .concat([{ sector: 'Energy', pe: 5, pb: 1, dy: 0 }, { sector: 'Energy', pe: 5, pb: 1, dy: 0 }]);
    const m = sectorMultiples(rows);
    strictEqual(m.Energy.dy, 0.05);
    strictEqual(m.Energy.nDy, 5);
  });

  test('the index yield weights each member, non-payers in at zero', () => {
    const stocks = [['AAAA', 0, 0, 5000, 'X'], ['BBBB', 0, 0, 5000, 'X']];
    const multiples = [{ ticker: 'AAAA', price: 100, eps: 10, bvps: 50, dps: 6 }, { ticker: 'BBBB', price: 100, eps: 10, bvps: 50, dps: 0 }];
    const ix = indexValuation({ date: 'd', close: 1, stocks, rows: [], multiples });
    strictEqual(ix.dividendYield, 0.03);
    strictEqual(ix.coverage.dividends, 1);
    strictEqual(ix.sectors[0].dividendYield, 0.03);
  });
});

describe('mergeIndexHistory', () => {
  test('appends a new session in date order and replaces a re-run of the same one', () => {
    const h = [['2026-12-07', 5400, 9.5, 1.15, 1.1]];
    const once = mergeIndexHistory(h, { date: '2026-12-08', close: 5352, pe: 9.4, pb: 1.14, worthRatio: 1.14, dividendYield: 0.05 });
    deepStrictEqual(once[1], ['2026-12-08', 5352, 9.4, 1.14, 1.14, 0.05]);
    deepStrictEqual(once.map(r => r[0]), ['2026-12-07', '2026-12-08']);
    const again = mergeIndexHistory(once, { date: '2026-12-08', close: 5352, pe: 9.3, pb: 1.14, worthRatio: 1.14 });
    strictEqual(again.length, 2);
    strictEqual(again[1][2], 9.3);
    deepStrictEqual(mergeIndexHistory(null, { date: 'a', close: 1, pe: 2, pb: 3, worthRatio: 4 }), [['a', 1, 2, 3, 4, null]]);
  });
});

describe('parseFundamentals — the currency a company files in now', () => {
  const line = (date, value, currencyCode) => ({ asOfDate: date, reportedValue: { raw: value }, currencyCode });
  const answer = series => ({ timeseries: { result: Object.entries(series).map(([field, lines]) => ({ meta: {}, timestamp: [], [field]: lines })) } });

  test('a company that switched to dollars is read in dollars, its rupiah years dropped', () => {
    // CUAN, as Yahoo serves it: rupiah to 2023, dollars after.
    const f = parseFundamentals(answer({
      annualNetIncome: [line('2025-12-31', 134567000, 'USD'), line('2023-12-31', 1.2e12, 'IDR'), line('2024-12-31', 160785000, 'USD')],
      annualOrdinarySharesNumber: [line('2023-12-31', 1.12e11, 'IDR'), line('2025-12-31', 1.124e11, 'USD')],
    }));
    strictEqual(f.currency, 'USD');
    deepStrictEqual(f.annualNetIncome.map(p => p.date), ['2024-12-31', '2025-12-31']);
    // A share count is not money: every filing kept, oldest first.
    deepStrictEqual(f.annualOrdinarySharesNumber.map(p => p.date), ['2023-12-31', '2025-12-31']);
  });

  test('a rupiah filer is untouched, and nulls and missing values are skipped', () => {
    const f = parseFundamentals(answer({ annualNetIncome: [line('2024-12-31', 5, 'IDR'), null, { asOfDate: '2025-12-31', reportedValue: {} }] }));
    strictEqual(f.currency, 'IDR');
    deepStrictEqual(f.annualNetIncome, [{ date: '2024-12-31', value: 5 }]);
    deepStrictEqual(parseFundamentals(null), {});
  });
});

// ── Shared helpers (lib/dates.js, lib/stats.js, lib/batch.js) ──
// The pages import these too (isoWeek, mean, ema), so a change here moves both sides.
import { addDays, daysBetween, isIsoDate, monthBefore, isoWeek, wibDateString } from './lib/dates.js';
import { mean, sd, median as middle, percentile as pctile, ema } from './lib/stats.js';
import { forEachBatch } from './lib/batch.js';

describe('dates — calendar days in UTC', () => {
  test('adding and counting days crosses months, years and leap days', () => {
    strictEqual(addDays('2026-02-27', 2), '2026-03-01');
    strictEqual(addDays('2024-02-28', 1), '2024-02-29');
    strictEqual(addDays('2026-01-01', -1), '2025-12-31');
    strictEqual(daysBetween('2026-10-20', '2026-11-19'), 30);
    strictEqual(daysBetween('2026-11-19', '2026-10-20'), -30);
  });
  test('a real date only', () => {
    ok(isIsoDate('2024-02-29'));
    ok(!isIsoDate('2026-02-29'));
    ok(!isIsoDate('2026-13-01'));
    ok(!isIsoDate('2026-1-01'));
    ok(!isIsoDate(null));
  });
  test('months', () => {
    strictEqual(monthBefore('2026-01'), '2025-12');
    strictEqual(monthBefore('2026-11'), '2026-10');
    deepStrictEqual(monthsSpanned('2025-11-30', '2026-02-01'), ['2025-11', '2025-12', '2026-01', '2026-02']);
  });
  test('ISO weeks: the week that holds the Thursday names the year', () => {
    strictEqual(isoWeek('2026-01-01'), '2026-01'); // a Thursday
    strictEqual(isoWeek('2027-01-01'), '2026-53'); // a Friday: still 2026's last week
    strictEqual(isoWeek('2024-12-30'), '2025-01'); // a Monday: already 2025's first
    strictEqual(isoWeek('2026-11-09'), isoWeek('2026-11-13')); // Monday and Friday share a week
  });
  test('the Jakarta day rolls over at 17:00 UTC', () => {
    strictEqual(wibDateString(new Date('2026-11-12T16:59:00Z')), '2026-11-12');
    strictEqual(wibDateString(new Date('2026-11-12T17:00:00Z')), '2026-11-13');
  });
});

describe('stats', () => {
  test('mean, sample sd, median', () => {
    strictEqual(mean([1, 2, 3, 4]), 2.5);
    ok(Math.abs(sd([2, 4, 4, 4, 5, 5, 7, 9]) - 2.138) < 1e-3);
    strictEqual(middle([3, 1, 2]), 2);
    strictEqual(middle([4, 1, 3, 2]), 2.5);
    strictEqual(middle([]), null);
  });
  test("percentile is numpy's linear method (LPM depends on it)", () => {
    strictEqual(pctile([1, 2, 3, 4], 75), 3.25);
    strictEqual(pctile([10], 75), 10);
    ok(Number.isNaN(pctile([], 50)));
  });
  test('ema seeds with the first value and restarts after a gap', () => {
    deepStrictEqual(ema([2, 4, null, 6, 8], 3), [2, 3, null, 6, 7]);
  });
});

describe('batch', () => {
  test('batches in order, pausing only between them', async () => {
    const seen = [];
    await forEachBatch([1, 2, 3, 4, 5], { size: 2 }, (batch, offset) => { seen.push([offset, batch]); });
    deepStrictEqual(seen, [[0, [1, 2]], [2, [3, 4]], [4, [5]]]);
  });
});

// ── lib/db.js against an in-memory DynamoDB (fixtures/fake-dynamodb.js) ──
// The real SDK and wire protocol, no AWS: what goes in comes back out, a scan
// reads every page, and writes DynamoDB hands back unprocessed are retried.
import { startFakeDynamo, useFakeDynamo } from './fixtures/fake-dynamodb.js';
import { before, after } from 'node:test';

describe('db — round trips through the DocumentClient', () => {
  let fake, db;
  before(async () => {
    fake = await startFakeDynamo({ pageSize: 5 }); // small pages: every scan below pages
    useFakeDynamo(fake.url);
    db = await import('./lib/db.js');
  });
  after(() => fake.close());

  const day = i => ({
    date: `2026-10-${String(i + 1).padStart(2, '0')}`, advances: 300 + i, declines: 200, unchanged: 100,
    spread: 100 + i, ratio: 1.5, adLine: i, mcClellan: -3.25, pctAdvancing: 60, ihsg: 7000, ihsgVolume: null,
    above200: 150 + i, ma200Count: 900, pctAbove200: 16.67,
  });

  test('the breadth series comes back whole, in date order, across scan pages', async () => {
    fake.items.clear();
    await db.batchPutData([...Array(23).keys()].map(day).reverse());
    await db.putValuation([{ ticker: 'BBCA' }], 1); // not a daily row: never in the series
    const rows = await db.getAllData();
    strictEqual(rows.length, 23);
    strictEqual(rows[0].date, '2026-10-01');
    strictEqual(rows[22].advances, 322);
    strictEqual(rows[0].ihsgVolume, null); // a missing field reads back as null
    strictEqual(rows[0].ihsgOpen, null);
    strictEqual(rows[22].above200, 172); // the 200-day MA count survives the round trip
    strictEqual(rows[22].ma200Count, 900);
    strictEqual(rows[22].pctAbove200, 16.67);
  });

  test('writes handed back as unprocessed are retried, not lost', async () => {
    fake.items.clear();
    fake.state.unprocessedOnce = 4;
    fake.state.batchCalls = 0;
    await db.batchPutData([...Array(10).keys()].map(day));
    strictEqual((await db.getAllData()).length, 10);
    strictEqual(fake.state.batchCalls, 2); // the first batch, then its four retried
    fake.state.unprocessedOnce = 3;
    await db.deleteDates(['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04']);
    strictEqual((await db.getAllData()).length, 6);
  });

  test('a prefix scan finds only its own items', async () => {
    fake.items.clear();
    for (const d of ['2026-12-05', '2026-12-08', '2026-12-07']) {
      await db.putSentiment({ date: d, score: 10, label: 'neutral', summary: '', headlineCount: 9, method: 'beyond-tape', events: [{ event: d }] });
    }
    await db.putMa200wDaily({ date: '2026-12-08', universeCount: 800, pctNear: 12, pctBelow: 60 });
    await db.putMa200wDaily({ date: '2026-12-09', universeCount: 801, pctNear: 11, pctBelow: 61, pctAboveW: 31.5 });
    const sentiment = await db.getAllSentiment();
    deepStrictEqual(sentiment.map(s => s.date), ['2026-12-05', '2026-12-07', '2026-12-08']);
    deepStrictEqual(sentiment[2].events, [{ event: '2026-12-08' }]);
    // A backfilled day has no weighted share; a refreshed one does.
    deepStrictEqual(await db.getAllMa200wDaily(), [
      { date: '2026-12-08', universeCount: 800, pctNear: 12, pctBelow: 60, pctAboveW: null },
      { date: '2026-12-09', universeCount: 801, pctNear: 11, pctBelow: 61, pctAboveW: 31.5 },
    ]);
  });

  test('whole-collection items read back as written, and as empty before the first write', async () => {
    fake.items.clear();
    deepStrictEqual(await db.getValuation(), { updatedAt: null, attempted: 0, rows: [], multiples: null });
    deepStrictEqual(await db.getSectors(), {});
    await db.putValuation([{ ticker: 'BBCA', fairValue: 1 }], 957, { rows: [], sectors: {} });
    const v = await db.getValuation();
    strictEqual(v.attempted, 957);
    deepStrictEqual(v.rows, [{ ticker: 'BBCA', fairValue: 1 }]);
    await db.putSectors({ BBCA: 'Financial Services' });
    strictEqual(await db.putSectors({ TLKM: 'Communication Services' }), 2); // merged, never shrunk
    deepStrictEqual(await db.getNames(), {});
    await db.putNames({ BBCA: 'PT Bank Central Asia Tbk', TLKM: 'old' });
    strictEqual(await db.putNames({ TLKM: 'PT Telkom Indonesia (Persero) Tbk' }), 2);
    deepStrictEqual(await db.getNames(), { BBCA: 'PT Bank Central Asia Tbk', TLKM: 'PT Telkom Indonesia (Persero) Tbk' });
  });

  test('a lock is held until released', async () => {
    fake.items.clear();
    strictEqual(await db.acquireRefreshLock(), true);
    strictEqual(await db.acquireRefreshLock(), false);
    await db.releaseRefreshLock();
    strictEqual(await db.acquireRefreshLock(), true);
  });

  // The API handler, on the same in-memory table (index.js reads it through lib/db.js).
  const call = async (method, path, headers = {}) => {
    const { handler } = await import('./index.js');
    const res = await handler({ requestContext: { http: { method } }, rawPath: path, headers });
    return { status: res.statusCode, body: JSON.parse(res.body), cache: res.headers['Cache-Control'] };
  };

  test('routes: a path with or without its trailing slash, cached; unknown paths 404', async () => {
    fake.items.clear();
    await db.batchPutData([...Array(3).keys()].map(day));
    for (const path of ['/api/ad', '/api/ad/']) {
      const res = await call('GET', path);
      strictEqual(res.status, 200);
      strictEqual(res.body.count, 3);
      ok(res.cache.includes('s-maxage'));
    }
    strictEqual((await call('GET', '/api/nope')).status, 404);
    strictEqual((await call('GET', '/api/bandarmology/TOOLONG')).status, 404);
    strictEqual((await call('OPTIONS', '/api/ad')).status, 200);
  });

  test('dates in the path are checked, and a range is capped at 14 months', async () => {
    strictEqual((await call('GET', '/api/movers/2026-02-30/2026-03-01')).status, 400);
    strictEqual((await call('GET', '/api/session/yesterday')).status, 400);
    strictEqual((await call('GET', '/api/foreign/2024-01-01/2026-01-01')).status, 400);
    const empty = await call('GET', '/api/movers/2026-03-01/2026-03-31');
    strictEqual(empty.status, 200); // nothing on record is an answer, held briefly
    strictEqual(empty.body.success, false);
    ok(!empty.cache.includes('s-maxage'));
  });

  test('every refresh route needs the key — sentiment too — compared in full', async () => {
    process.env.REFRESH_API_KEY = 'right-key';
    for (const path of ['/api/ad/refresh', '/api/valuation/refresh', '/api/sentiment/refresh', '/api/freefloat/refresh']) {
      strictEqual((await call('POST', path)).status, 401, path);
      strictEqual((await call('POST', path, { 'X-Api-Key': 'right-ke' })).status, 401, path);
      strictEqual((await call('POST', path, { 'x-api-key': 'right-key-and-more' })).status, 401, path);
    }
    delete process.env.REFRESH_API_KEY;
    strictEqual((await call('POST', '/api/ad/refresh', { 'x-api-key': '' })).status, 401); // no key set: closed
  });
});

describe('public expose archive — file names to filings', () => {
  const key = name => `${EXPOSE_PREFIX}${name.split('_f_')[1].split('_')[2]}/${name}`;
  const deck = '24_jan_25_materi_2_f_31847784_0_ZBRA_Public_Expose_31847784_lamp2_pdf.pdf';

  test('a dated attachment: company, the day the IDX posted it, kind, part, announcement', () => {
    deepStrictEqual(parseExposeKey(key(deck)), { code: 'ZBRA', file: deck, date: '2025-01-24', kind: 'materi', part: 2, id: '31847784' });
    // The IDX's own file name varies after the code; only the prefix is read.
    const other = '1_apr_24_other_1_f_31621537_0_ACES_Laporan_Informasi_dan_Fakta_Material_31621537.pdf';
    strictEqual(parseExposeKey(key(other)).date, '2024-04-01');
  });

  test('anything else is left out, never guessed', () => {
    strictEqual(parseExposeKey(`${EXPOSE_PREFIX}BBRI/f-32029578-0_BBRI_Public_Expose_32029578_lamp2.pdf`), null); // no date
    strictEqual(parseExposeKey(`${EXPOSE_PREFIX}BBRI/31_feb_26_other_1_f_1_0_BBRI_x.pdf`), null);   // no such day
    strictEqual(parseExposeKey(`${EXPOSE_PREFIX}BBRI/3_foo_26_other_1_f_1_0_BBRI_x.pdf`), null);    // no such month
    strictEqual(parseExposeKey(`${EXPOSE_PREFIX}BBCA/3_feb_26_other_1_f_1_0_BBRI_x.pdf`), null);    // filed under another code
    strictEqual(parseExposeKey(`financial-reports/BBRI/3_feb_26_other_1_f_1_0_BBRI_x.pdf`), null); // another prefix
    strictEqual(parseExposeKey(`${EXPOSE_PREFIX}BBRI/3_feb_26_other_1_f_1_0_BBRI_x.txt`), null);
  });

  test("one row per announcement, its attachments in order, newest first; totals count what's listed", () => {
    const o = (name, size, modified = '2026-12-11T00:00:00.000Z') => ({ key: key(name), size, modified });
    const a = buildExposeIndex([
      o('7_feb_23_hasil_2_f_31255095_0_ZATA_Public_Expose_31255095_lamp2_pdf.pdf', 20),
      o('3_feb_23_materi_1_f_31253902_0_ZATA_Public_Expose_31253902_lamp1_pdf.pdf', 5),
      o('7_feb_23_hasil_1_f_31255095_0_ZATA_Public_Expose_31255095_lamp1_pdf.pdf', 10, '2026-12-11T07:16:19.000Z'),
      o('7_feb_23_materi_1_f_31255000_0_ABBA_Public_Expose_31255000_lamp1_pdf.pdf', 1),
      { key: `${EXPOSE_PREFIX}BBRI/f-32029578-0_BBRI_Public_Expose_32029578_lamp2.pdf`, size: 99, modified: '2027-01-01T00:00:00.000Z' },
    ]);
    deepStrictEqual(a.data.map(r => [r[0], r[1], r[2], r[4].map(p => p[0])]), [
      ['ABBA', '2023-02-07', 'materi', [1]], // same day: by code
      ['ZATA', '2023-02-07', 'hasil', [1, 2]],
      ['ZATA', '2023-02-03', 'materi', [1]],
    ]);
    deepStrictEqual(a.data[1][4][1], [2, 20, '7_feb_23_hasil_2_f_31255095_0_ZATA_Public_Expose_31255095_lamp2_pdf.pdf']);
    deepStrictEqual({ filings: a.filings, files: a.files, bytes: a.bytes, companies: a.companies, skipped: a.skipped },
      { filings: 3, files: 4, bytes: 36, companies: 2, skipped: 1 });
    strictEqual(a.updatedAt, '2026-12-11T07:16:19.000Z'); // the skipped key's date doesn't count
    deepStrictEqual(buildExposeIndex([]).data, []);
  });
});

describe('parseRssItems — a real XML parser', () => {
  test('a tag with attributes, entities in and out of CDATA, markup flattened', () => {
    const feed = `<?xml version="1.0"?><rss version="2.0"><channel><title>x</title>
      <item><title type="html">IHSG &amp; Rupiah</title><link>https://a.test/1</link>
        <description><![CDATA[<img src="x.jpg"/> Naik&nbsp;1,2% &#8212; asing\nmasuk]]></description>
        <pubDate>Tue, 08 Dec 2026 10:00:00 +0700</pubDate></item>
      <item><title>2026</title><link>https://a.test/2</link></item>
    </channel></rss>`;
    const items = parseRssItems(feed);
    strictEqual(items.length, 2);
    strictEqual(items[0].title, 'IHSG & Rupiah — Naik 1,2% — asing masuk');
    strictEqual(items[0].pubDate.toISOString(), '2026-12-08T03:00:00.000Z');
    strictEqual(items[1].title, '2026'); // stays text, not the number 2026
  });
  test('not a feed: no items, no throw', () => {
    deepStrictEqual(parseRssItems('<html><body>403 Forbidden</body></html>'), []);
    deepStrictEqual(parseRssItems('not xml at all <<<'), []);
    deepStrictEqual(parseRssItems(''), []);
  });
});
