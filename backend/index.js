// ──────────────────────────────────────────────
// Lambda Handler (supports REST API v1 & HTTP API v2)
// ──────────────────────────────────────────────

import { getAllTickers, IDX_TICKERS } from './lib/tickers.js';
import { fetchChart, fetchQuotes, computeSeries, foldTicker, foldAboveMa } from './scrapers/yahoo.js';
import { buildValuations, fetchShareCounts, indexValuation, mergeIndexHistory } from './scrapers/valuation.js';
import { fetchHeadlines, filterToday } from './scrapers/news.js';
import { wibDateString, addDays, monthBefore, monthsSpanned } from './lib/dates.js';
import { forEachBatch } from './lib/batch.js';
import { scoreSentiment } from './scrapers/sentiment.js';
import { ma200wSnapshot, summarizeMa200w, indexWeekly, thinWeekly } from './scrapers/ma200w.js';
import { computeMovers, moversHistoryStart, BASELINE_FLOATS, aggregateMovers, aggregateSession, parseRange, MOVERS_SESSIONS } from './scrapers/movers.js';
import { foreignSpan } from './scrapers/bandarmology.js';
import { createLedger, ledgerSpan, rankLedger, ledgerMoves } from './scrapers/ledger.js';
import { buildFloatSnapshot } from './scrapers/freefloat.js';
import { timingSafeEqual } from 'node:crypto';
import { invalidateApiCache, CACHE_DAY, CACHE_SHORT, CACHE_HOUR } from './lib/cdn.js';
import { listObjects } from './lib/bucket.js';
import { buildExposeIndex, EXPOSE_PREFIX } from './scrapers/expose.js';
import { getAllData, batchPutData, deleteDates, putValuation, getValuation, getIndexValuation, putIndexValuation, getIndexCloses, putIndexCloses, putSentiment, getAllSentiment, putMa200wDaily, getAllMa200wDaily, putMa200wSnapshot, getMa200wSnapshot, putMovers, getMovers, putMoversMonths, getMoversDays, putFloatSnapshot, getFloatSnapshots, getSectors, putSectors, getNames, putNames, putLedger, getLedger, getTopDay, getBandarmology, getBandarmologyStock, getForeignDays, acquireRefreshLock, releaseRefreshLock, acquireValuationLock, releaseValuationLock, acquireSentimentCooldown, releaseSentimentCooldown } from './lib/db.js';

// The research bucket the public expose PDFs are kept in (outside Terraform).
const EXPOSE_BUCKET = process.env.EXPOSE_BUCKET || 'sulaksono-idx-data';

const BASE_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Api-Key',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
};

// GET endpoints return data that changes only when a job writes it, so a
// successful answer stays at the CloudFront edge for a day and the job clears
// the cache when it is done (lib/cdn.js). "Nothing on record" answers
// (`success: false`) stay short: that date may be written within the hour.
// Mutations (refresh) stay uncached — they must never be served from an edge.
function response(status, body, { cacheable = false, cache: hold = CACHE_DAY } = {}) {
  const cache = !cacheable ? 'no-store' : body?.success === false ? CACHE_SHORT : hold;
  return {
    statusCode: status,
    headers: {
      ...BASE_HEADERS,
      'Cache-Control': cache,
    },
    body: JSON.stringify(body),
  };
}

function getMethod(event) {
  return event.requestContext?.http?.method || event.httpMethod || '';
}

function getPath(event) {
  let p = event.rawPath || event.path || '';
  p = p.replace(/^\/[^/]+(\/api)/, '$1');
  return p;
}

// The refresh POST routes are public (anyone who finds finance.sulaksono.id can
// hit them) but expensive: each re-scrapes Yahoo and burns Lambda/LLM cost.
// They are gated behind a shared secret (REFRESH_API_KEY, provisioned by
// Terraform). The EventBridge cron path bypasses this entirely — it invokes the
// Lambda directly under IAM, not through API Gateway.
function getHeader(event, name) {
  const headers = event.headers || {};
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key];
  }
  return null;
}

function isRefreshAuthorized(event) {
  const key = process.env.REFRESH_API_KEY;
  if (!key) return false; // not configured → deny (fail closed)
  const given = Buffer.from(String(getHeader(event, 'x-api-key') ?? ''));
  const want = Buffer.from(key);
  // Constant-time, so response timing can't leak the key a byte at a time.
  return given.length === want.length && timingSafeEqual(given, want);
}

// Always re-scrape the full history and recompute the entire series fresh. This
// guarantees the whole breadth series is consistent with the current universe —
// no stale counts from prior runs. The universe is the FULL IDX list (~957
// stocks), so a run takes several minutes; ensure the Lambda timeout allows it
// (900s is configured). Counts are folded per-day incrementally (see below) to
// keep memory bounded for the large universe.
const DAYS_BACK = 6100; // ~16.7 calendar years (history back to ~2010)

// Movers are stored for the last 252 sessions — at most 14 calendar months.
const MAX_RANGE_MONTHS = 14;

async function refreshData() {
  const locked = await acquireRefreshLock();
  if (!locked) {
    return { success: false, message: 'Refresh already in progress', locked: true };
  }

  try {
    const tickers = await getAllTickers();
    console.log(`Scraping ${tickers.length} tickers, ${DAYS_BACK} days back`);

    // IHSG index (^JKSE) OHLC and volume for the price panel. fetchChart turns
    // a missing volume into 0, and the index never trades zero, so 0 → null.
    // A newest bar Yahoo left without a close is filled from its quote, and
    // remembered, so the session stays once it is no longer the newest
    // (parseChart). Losing the record only costs that: never the refresh.
    const knownCloses = await getIndexCloses().catch(err => { console.error('IHSG closes unread:', err.message); return {}; });
    const indexBars = await fetchChart('^JKSE', DAYS_BACK, { closes: knownCloses });
    const fresh = indexBars.filter(b => b.filled);
    if (fresh.length) {
      for (const b of fresh) knownCloses[b.date] = b.close;
      console.log(`IHSG close filled from Yahoo's quote: ${fresh.map(b => `${b.date} ${b.close}`).join(', ')}`);
      await putIndexCloses(knownCloses).catch(err => console.error('IHSG closes unsaved:', err.message));
    }
    const indexMap = {};
    for (const b of indexBars) {
      indexMap[b.date] = {
        ihsgOpen: b.open, ihsgHigh: b.high, ihsgLow: b.low, ihsg: b.close,
        ihsgVolume: b.volume > 0 ? b.volume : null,
      };
    }
    console.log(`IHSG index bars: ${indexBars.length}`);
    // Reference "today" for the 200-week MA staleness check below — a
    // suspended/reassigned ticker's last bar can be long stale, and without a
    // real reference date that reads as sitting motionless AT its line
    // instead of what it is: a stock that hasn't traded in months.
    const latestIndexDate = indexBars[indexBars.length - 1]?.date;
    // The movers estimate only needs the last year of closes, not 16 years.
    const moversFrom = moversHistoryStart(indexBars);

    // Fold each ticker's up/down/unchanged directly into per-day counts as we go,
    // instead of holding every ticker's full history in memory (≈957×1900 rows).
    const dayMap = {}; // date -> { date, advances, declines, unchanged }
    // 200-week MA distance rides along on the SAME fetch — DAYS_BACK already
    // covers far more than 200 weeks, so this costs zero extra Yahoo calls.
    const ma200wRows = [];
    // Index movers ride along too: the last year of closes plus each ticker's
    // share counts (one small extra Yahoo call per ticker, made in parallel
    // with its chart fetch). See scrapers/movers.js.
    const moverInputs = [];
    // Every stock's close and running volume/value on each session of the same
    // trailing year as the movers (plus the session before, as a baseline), for
    // the top lists over a session or any range. See scrapers/ledger.js.
    const ledgerSessions = indexBars.slice(-(MOVERS_SESSIONS + 1)).map(b => b.date);
    const ledger = ledgerSessions.length > 1 ? createLedger(ledgerSessions) : null;
    let successCount = 0;
    let failCount = 0;

    // Batches of 6, 1.5s apart: ~5 minutes for the listing, polite to Yahoo.
    await forEachBatch(tickers, { size: 6, delayMs: 1500 }, async batch => {
      const results = await Promise.all(batch.map(ticker => Promise.all([
        fetchQuotes(ticker, DAYS_BACK),
        fetchShareCounts(ticker),
      ])));

      for (let j = 0; j < batch.length; j++) {
        const [quotes, shares] = results[j];
        const MIN_DATA_POINTS = 10;
        if (quotes.length >= MIN_DATA_POINTS) {
          foldTicker(dayMap, quotes); // adjusted closes, stale gaps skipped (yahoo.js)
          foldAboveMa(dayMap, quotes); // % above the 200-day MA, same bars (yahoo.js)
          successCount++;

          const snap = ma200wSnapshot(quotes, latestIndexDate, { trail: true });
          if (snap) ma200wRows.push({ ticker: batch[j].replace(/\.JK$/, ''), ...snap });
        } else {
          failCount++;
        }

        // Not gated on MIN_DATA_POINTS: a week-old listing is already in the index.
        const recent = quotes.filter(q => q.date >= moversFrom);
        if (ledger && recent.length) ledger.add(batch[j].replace(/\.JK$/, ''), recent);
        if (recent.length && shares.length) {
          moverInputs.push({
            ticker: batch[j].replace(/\.JK$/, ''),
            bars: recent.map(q => ({ date: q.date, close: q.close })),
            shares,
          });
        }
      }
    });

    if (successCount === 0) {
      return { success: false, message: 'No ticker data fetched', successCount: 0, failCount };
    }

    // Recompute the FULL series from the fresh scrape (drops phantom days).
    const series = computeSeries(Object.values(dayMap));

    // Attach IHSG index OHLC and volume per date.
    for (const row of series) {
      const idx = indexMap[row.date] || {};
      row.ihsg = idx.ihsg ?? null;
      row.ihsgOpen = idx.ihsgOpen ?? null;
      row.ihsgHigh = idx.ihsgHigh ?? null;
      row.ihsgLow = idx.ihsgLow ?? null;
      row.ihsgVolume = idx.ihsgVolume ?? null;
    }

    // Overwrite the series and delete any dates no longer present.
    const existing = await getAllData();
    const seriesDates = new Set(series.map(d => d.date));
    const staleDates = existing.map(d => d.date).filter(date => !seriesDates.has(date));

    await batchPutData(series);
    if (staleDates.length > 0) {
      console.log(`Deleting ${staleDates.length} stale day(s): ${staleDates.join(', ')}`);
      await deleteDates(staleDates);
    }

    // Logged, not thrown: the movers lean on inputs breadth doesn't (share
    // counts, the free-float snapshots), and the breadth series above is
    // already written — a failure here must not report the whole refresh as failed.
    let moverDays = 0;
    let indexWeights = null;   // { ticker: % of the IHSG } going into the latest session, for the 200-week page
    try {
      const floatSnapshots = [BASELINE_FLOATS, ...await getFloatSnapshots()];
      // Sectors come from the valuation job; before its first run there are
      // none, and the sessions simply carry no sector totals.
      const sectors = await getSectors();
      const sectorOf = Object.keys(sectors).length ? sectors : null;
      const movers = computeMovers(indexBars, moverInputs, { floatSnapshots, sectorOf });
      if (movers.length > 0) {
        const floatAsOf = floatSnapshots.map(snap => snap.date).sort().pop();
        // Two shapes: each session's top five for the hover (`_movers`), and
        // every stock's points, a month per item, for date ranges.
        await putMovers(movers.map(({ m, ...day }) => day), floatAsOf);
        await putMoversMonths(movers.map(({ up, down, rest, ...day }) => day));
        moverDays = movers.length;
        const latest = movers[movers.length - 1];
        indexWeights = Object.fromEntries(Object.entries(latest.m || {}).map(([t, v]) => [t, v[2] / 100]));
      }
    } catch (err) {
      console.error('Index movers failed:', err);
    }

    // The 200-week page, after the movers so it has the index weights. Today's
    // per-ticker table overwrites the single snapshot (like Valuation), with
    // each stock's name and sector from the valuation job and its weight in
    // the IHSG; the market-wide reading joins the daily series (like
    // Sentiment), one point per refresh. Logged, not thrown, like the movers.
    try {
      if (ma200wRows.length > 0) {
        const [valuation, sectors] = await Promise.all([getValuation().catch(() => null), getSectors().catch(() => ({}))]);
        const names = {};
        for (const r of [...(valuation?.multiples?.rows || []), ...(valuation?.rows || [])]) if (r.name) names[r.ticker] = r.name;
        for (const r of ma200wRows) {
          if (names[r.ticker]) r.name = names[r.ticker];
          if (sectors[r.ticker]) r.sector = sectors[r.ticker];
          if (indexWeights?.[r.ticker] > 0) r.w = Math.round(indexWeights[r.ticker] * 1000) / 1000;
        }
        ma200wRows.sort((a, b) => Math.abs(a.pctFromMa) - Math.abs(b.pctFromMa));
        await putMa200wSnapshot(ma200wRows, indexWeekly(indexBars));
        const latestDate = series[series.length - 1]?.date;
        if (latestDate) await putMa200wDaily({ date: latestDate, ...summarizeMa200w(ma200wRows, 5, indexWeights) });
      }
    } catch (err) {
      console.error('200-week readings failed:', err);
    }

    // Same rule: the ledger rides along, and a failure here is logged only.
    let topDays = 0;
    try {
      if (ledger) {
        const days = ledger.result();
        topDays = days.size;
        await putLedger(days);
      }
    } catch (err) {
      console.error('Session ledger failed:', err);
    }

    await invalidateApiCache('breadth refresh');
    console.log(`Refresh complete: ${successCount} OK, ${failCount} failed, ${series.length} days stored, ${ma200wRows.length} with a 200w MA, ${moverDays} days of movers from ${moverInputs.length} tickers, ${topDays} sessions in the ledger`);

    return {
      success: true,
      message: 'Refreshed A/D data',
      tickersFetched: successCount,
      tickersFailed: failCount,
      daysStored: series.length,
      daysDropped: staleDates.length,
      latestDate: series[series.length - 1]?.date,
      ma200wTickers: ma200wRows.length,
      moverDays,
    };
  } finally {
    await releaseRefreshLock();
  }
}

// Valuations move only when a company files, so this runs on its own schedule —
// not with the daily breadth job. Each ticker costs three Yahoo calls, so the
// two jobs together would exceed the 900s Lambda timeout.
async function refreshValuations() {
  const locked = await acquireValuationLock();
  if (!locked) {
    return { success: false, message: 'Valuation refresh already in progress', locked: true };
  }

  try {
    const tickers = await getAllTickers();
    console.log(`Valuing ${tickers.length} tickers`);

    const { rows, failed, sectors, names, multiples, sectorMedians } = await buildValuations(tickers);
    // Saved before the valued-rows check: the sector map and the names are
    // useful even on a night the valuations come back empty. Logged, never fatal.
    try {
      const known = await putSectors(sectors);
      console.log(`Sectors: ${Object.keys(sectors).length} this run, ${known} known`);
      const named = await putNames(names);
      console.log(`Names: ${Object.keys(names).length} this run, ${named} known`);
    } catch (err) {
      console.error('Sector map or names failed:', err);
    }
    if (rows.length === 0) {
      return { success: false, message: 'No valuations computed', tickersFailed: failed };
    }

    await putValuation(rows, tickers.length, { rows: multiples, sectors: sectorMedians });
    // The index as one company, from the same run. Logged, never fatal: the
    // company figures are already written.
    try {
      const index = await refreshIndexValuation(rows, multiples);
      console.log(index
        ? `Index ${index.date}: P/E ${index.pe}, P/BV ${index.pb}, worth ${index.worth} on ${index.coverage.worth} of the weight`
        : 'Index valuation: no session weights on record');
    } catch (err) {
      console.error('Index valuation failed:', err);
    }
    await invalidateApiCache('valuation refresh');
    console.log(`Valuation complete: ${rows.length} valued, ${failed} without usable fundamentals, ${multiples.length} with a P/E or P/BV`);

    return {
      success: true,
      message: 'Refreshed valuations',
      tickersValued: rows.length,
      tickersFailed: failed,
      cheapest: rows[0]?.ticker,
    };
  } finally {
    await releaseValuationLock();
  }
}

// The IHSG priced as one company (indexValuation), on the latest session's own
// index weights: the movers' free-float weights, capped, HSC stocks out. The
// breadth refresh writes them at 17:00 WIB, an hour before this job runs.
async function refreshIndexValuation(rows, multiples) {
  const today = wibDateString();
  const monthAgo = addDays(today, -35);
  const [days, sectors, { history }] = await Promise.all([
    getMoversDays(monthsSpanned(monthAgo, today)), getSectors(), getIndexValuation(),
  ]);
  const last = days.filter(d => d.m).sort((a, b) => (a.date < b.date ? -1 : 1)).pop();
  if (!last) return null;
  const stocks = Object.entries(last.m).map(([t, [pts, pct, bp]]) => [t, pts, pct, bp ?? null, sectors[t] || null]);
  const index = indexValuation({ date: last.date, close: last.close, stocks, rows, multiples });
  if (!index) return null;
  await putIndexValuation(index, mergeIndexHistory(history, index));
  return index;
}

// Free floats change on corporate events (a sell-down, a placement), not with
// the tape, so this runs on its own monthly trigger — `job: "freefloat"` — and
// never inside the daily breadth scrape: ~960 pages takes ~6 minutes. Each run
// adds a dated snapshot; the movers estimate picks the one in force per session.
// No lock: two overlapping runs would write the same dated item twice.
async function refreshFreeFloat() {
  console.log(`Fetching free floats for ${IDX_TICKERS.length} codes`);
  const { floats, count, attempted, usable } = await buildFloatSnapshot(IDX_TICKERS);
  if (!usable) {
    console.error(`Free floats: only ${count} of ${attempted} codes answered — snapshot not stored`);
    return { success: false, message: `Only ${count} of ${attempted} codes returned a float — not stored`, floats: count, attempted };
  }

  const date = wibDateString();
  await putFloatSnapshot({ date, floats, attempted });
  console.log(`Free floats complete: ${date}, ${count} of ${attempted} codes`);
  return { success: true, message: 'Refreshed free floats', date, floats: count, attempted };
}

// Market-wide only (not per-ticker), and its own trigger like valuation. Unlike
// the free Yahoo-only jobs, each run is a billed LLM call, so the POST route
// needs the refresh key like the others; acquireSentimentCooldown is a second
// guard against back-to-back runs.
const MIN_TODAY_HEADLINES = 3;

async function refreshSentiment() {
  const cooled = await acquireSentimentCooldown();
  if (!cooled) {
    return { success: false, message: 'Sentiment was refreshed too recently — try again in a few minutes', locked: true };
  }

  const all = await fetchHeadlines();
  let headlines = filterToday(all);
  if (headlines.length < MIN_TODAY_HEADLINES) {
    // Thin news day (or the cron ran before much had published) — fall back to
    // the most recent headlines regardless of date rather than skip the day.
    headlines = all.slice().sort((a, b) => (b.pubDate || 0) - (a.pubDate || 0)).slice(0, 20);
  }
  if (headlines.length === 0) {
    await releaseSentimentCooldown(); // no LLM call made, no cost incurred — safe to retry sooner
    return { success: false, message: 'No headlines fetched' };
  }

  const result = await scoreSentiment(headlines);
  if (!result) {
    return { success: false, message: 'LLM response unparseable', headlineCount: headlines.length };
  }

  const date = wibDateString();
  await putSentiment({ date, ...result, headlineCount: headlines.length });
  console.log(`Sentiment complete: ${date} score=${result.score} method=${result.method} events=${result.events.length} (${headlines.length} headlines)`);

  await invalidateApiCache('sentiment refresh');
  return {
    success: true,
    message: 'Refreshed sentiment',
    date,
    score: result.score,
    label: result.label,
    method: result.method,
    events: result.events,
    headlineCount: headlines.length,
  };
}

// ── The API ──
// One entry per route: [method, path, handler(params, event)]. A path matches
// with or without a trailing slash; each `:name` segment is handed to the
// handler, in order. Dates always go in the path, never a query string:
// CloudFront's /api/* behaviour forwards no query strings (query_string =
// false), so ?from= would arrive empty and every range would share one cached
// answer. Refresh routes need the refresh key (EventBridge invokes the Lambda
// directly, under IAM, and never comes through here).

const ok = (body, cacheable = true) => response(200, { success: true, ...body }, { cacheable });
// "Nothing on record" is an answer, not an error: 200 + success:false keeps
// the page's console clean, and the CDN holds it briefly (lib/cdn.js).
const nothing = message => response(200, { success: false, message }, { cacheable: true });

/** A from/to (or one date) from the path, with the months it spans; or a 400 answer. */
function rangeOf(from, to = from) {
  const dates = parseRange(from, to);
  if (!dates) return { error: response(400, { error: 'Dates must be YYYY-MM-DD' }) };
  const months = monthsSpanned(dates.from, dates.to);
  // Only about a year is stored; a longer span can only cost reads.
  if (months.length > MAX_RANGE_MONTHS) return { error: response(400, { error: `Ranges are limited to ${MAX_RANGE_MONTHS} months` }) };
  return { ...dates, months };
}

const refreshRoute = job => async (_, event) => {
  if (!isRefreshAuthorized(event)) return response(401, { error: 'Unauthorized' });
  return response(200, await job());
};

// One session or a range of foreign flow, written by the openclaw job.
async function foreignRoute([from, to]) {
  const r = rangeOf(from, to);
  if (r.error) return r.error;
  // The month before too: a stock's price move starts at its last close before the range.
  const result = foreignSpan(await getForeignDays([monthBefore(r.from.slice(0, 7)), ...r.months]), r.from, r.to);
  return result ? ok(result) : nothing('No foreign flow on record in that range');
}

const ROUTES = [
  ['GET', '/api/ad', async () => {
    const data = await getAllData();
    return ok({ count: data.length, data });
  }],
  ['POST', '/api/ad/refresh', refreshRoute(refreshData)],

  ['GET', '/api/valuation', async () => {
    const [{ updatedAt, attempted, rows, multiples }, { latest, history }] = await Promise.all([getValuation(), getIndexValuation()]);
    return ok({
      count: rows.length, attempted, updatedAt, data: rows, multiples,
      index: latest, indexHistory: history,  // the IHSG as one company; null until the job's first run with it
    });
  }],
  ['POST', '/api/valuation/refresh', refreshRoute(refreshValuations)],

  ['GET', '/api/sentiment', async () => {
    const data = await getAllSentiment();
    return ok({ count: data.length, data });
  }],
  ['POST', '/api/sentiment/refresh', refreshRoute(refreshSentiment)],

  // No refresh route: this rides along with /api/ad/refresh (or the daily breadth cron).
  // The market-wide trend thinned to one reading a week before the last
  // year (back to 2014 once backfilled), the IHSG against its own line week
  // by week, and today's table.
  ['GET', '/api/ma200w', async () => {
    const [trend, snapshot] = await Promise.all([getAllMa200wDaily(), getMa200wSnapshot()]);
    return ok({ trend: thinWeekly(trend, 260), ihsg: snapshot.ihsg, updatedAt: snapshot.updatedAt, count: snapshot.rows.length, data: snapshot.rows });
  }],

  // ~6 minutes, so through API Gateway this returns 504 at 29s while the
  // Lambda finishes and stores the snapshot — the same as valuation.
  ['POST', '/api/freefloat/refresh', refreshRoute(refreshFreeFloat)],

  // Each session's top five; rides along with /api/ad/refresh like the 200-week page.
  ['GET', '/api/movers', async () => {
    const { updatedAt, floatAsOf, rows } = await getMovers();
    return ok({ updatedAt, floatAsOf, count: rows.length, data: rows });
  }],
  // A date range — or one date, from = to — summed over its sessions.
  ['GET', '/api/movers/:from/:to', async ([from, to]) => {
    const r = rangeOf(from, to);
    if (r.error) return r.error;
    const result = aggregateMovers(await getMoversDays(r.months), r.from, r.to);
    return result ? ok(result) : nothing('No sessions on record in that range');
  }],

  // One session for the front page's heatmap and top lists: every stock's
  // points, move, index weight and sector, plus the session's gainers,
  // losers, value and volume.
  ['GET', '/api/session/:date', async ([raw]) => {
    const r = rangeOf(raw);
    if (r.error) return r.error;
    const date = r.from;
    // The ledger's span for exactly this session: nothing if it wasn't one.
    const daySpan = list => { const sp = ledgerSpan(list, date, date); return sp?.to === date ? sp : null; };
    const [days, led, sectors] = await Promise.all([getMoversDays(r.months), getLedger(daySpan), getSectors()]);
    if (led?.stale) return response(200, { success: false, message: 'The session is being refreshed — try again in a minute.' });
    // Before the first refresh writes the ledger, the old per-month top lists.
    const top = led?.span ? rankLedger(led.base, led.end, { baseDate: led.span.base }) : led ? null : await getTopDay(date);
    const day = days.find(d => d.date === date);
    if (!day && !top) return nothing('No session on record for that date');
    const stocks = day
      ? Object.entries(day.m || {}).map(([t, [pts, pct, bp]]) => [t, pts, pct, bp ?? null, sectors[t] || null])
      : [];
    return ok({
      date,
      close: day?.close ?? null, change: day?.change ?? null, pct: day?.pct ?? null, estimate: day?.estimate ?? null,
      stocks,  // [ticker, pts, pct, weightBp, sector]
      top,     // { gain, lose, value, volume }: [ticker, close, pct, value, volume]
    });
  }],
  // A date range on the Market Map: every index stock's points (added up),
  // move and weight going into the range, for the session map and the
  // attribution, plus the top lists across the whole listing from the
  // session ledger. A stock's move is its real close-to-close from the
  // ledger where there is one: compounding the movers' sessions only covers
  // the sessions a stock was IN the index (one that left for the HSC list
  // mid-range would show a part of its move).
  ['GET', '/api/session/:from/:to', async ([from, to]) => {
    const r = rangeOf(from, to);
    if (r.error) return r.error;
    const [days, led, sectors] = await Promise.all([
      getMoversDays(r.months),
      getLedger(list => ledgerSpan(list, r.from, r.to)),
      getSectors(),
    ]);
    if (led?.stale) return response(200, { success: false, message: 'The range is being refreshed — try again in a minute.' });
    const agg = aggregateSession(days, r.from, r.to);
    const span = led?.span;
    if (!agg && !span) return nothing('No sessions on record in that range');
    const moves = span ? ledgerMoves(led.base, led.end, { baseDate: span.base }) : {};
    const stocks = (agg?.stocks || []).map(([t, pts, pct, bp]) => [t, pts, moves[t] ?? pct, bp, sectors[t] || null]);
    return ok({
      from: agg?.from ?? span.from, to: agg?.to ?? span.to, sessions: agg?.sessions ?? span.sessions,
      change: agg?.change ?? null, pct: agg?.pct ?? null, estimate: agg?.estimate ?? null,
      stocks,  // [ticker, pts, pct, weightBp, sector]
      top: span ? rankLedger(led.base, led.end, { baseDate: span.base }) : null, // rows [ticker, close, pct, value, volume]
    });
  }],

  // Bandarmology: written by the openclaw server job (jobs/bandarmology/), so
  // there are no refresh routes — the Lambda cannot reach Stockbit.
  ['GET', '/api/bandarmology', async () => {
    const { updatedAt, asOf, attempted, rows } = await getBandarmology();
    return response(200, { success: rows.length > 0, updatedAt, asOf, attempted, count: rows.length, data: rows }, { cacheable: true });
  }],
  ['GET', '/api/bandarmology/:code', async ([raw]) => {
    if (!/^[A-Za-z]{4}$/.test(raw)) return null; // not a stock code: not a route
    const code = raw.toUpperCase();
    const stock = await getBandarmologyStock(code);
    if (!stock) return nothing(`No bandarmology series for ${code}`);
    return ok({ code, updatedAt: stock.updatedAt, count: stock.series.length, data: stock.series });
  }],
  ['GET', '/api/foreign/:date', foreignRoute],
  ['GET', '/api/foreign/:from/:to', foreignRoute],

  // The public expose archive: every filing in the research bucket, listed on
  // request, with the company names the valuation job keeps. The PDFs
  // themselves never pass through here: CloudFront serves them from the
  // bucket at /idx-public-expose/*. Uploads to the bucket clear no cache, so
  // this answer holds an hour at the edge, not a day.
  ['GET', '/api/expose', async () => {
    const [objects, names] = await Promise.all([listObjects(EXPOSE_BUCKET, EXPOSE_PREFIX), getNames()]);
    const archive = buildExposeIndex(objects);
    if (!archive.data.length) return nothing('No public expose filings on record');
    const named = {};
    for (const [code] of archive.data) if (names[code]) named[code] = names[code];
    return response(200, { success: true, ...archive, names: named }, { cacheable: true, cache: CACHE_HOUR });
  }],
].map(([method, path, handle]) => ({
  method,
  handle,
  pattern: new RegExp(`^${path.replace(/:[a-z]+/g, '([^/]+)')}/?$`),
}));

// Scheduled runs: EventBridge sends { source: 'aws.events', job }; no job is the breadth refresh.
const JOBS = { valuation: refreshValuations, sentiment: refreshSentiment, freefloat: refreshFreeFloat };

export const handler = async (event) => {
  try {
    if (event.source === 'aws.events') {
      const job = JOBS[event.job] || refreshData;
      console.log(`Scheduled ${event.job || 'breadth'} refresh triggered`);
      return { statusCode: 200, body: JSON.stringify(await job()) };
    }

    const method = getMethod(event);
    const path = getPath(event);
    if (method === 'OPTIONS') return response(200, {});

    for (const route of ROUTES) {
      if (route.method !== method) continue;
      const match = path.match(route.pattern);
      if (!match) continue;
      const answer = await route.handle(match.slice(1), event);
      if (answer) return answer;
    }
    return response(404, { error: `Not found: ${method} ${path}` });
  } catch (err) {
    console.error('Handler error:', err);
    // Public route — never return raw internals (paths, env state, stack
    // fragments) to an unauthenticated caller. Full detail goes to CloudWatch.
    return response(500, { error: 'Internal server error' });
  }
};
