// ──────────────────────────────────────────────
// DynamoDB Helper
// ──────────────────────────────────────────────
// Table: ihsg-adl (or TABLE_NAME env var)
// Partition Key: date (S) - required for idempotent writes
//
// Reads and writes go through the AWS SDK's DocumentClient (@aws-sdk/lib-dynamodb),
// so items are plain objects: no { S: … } / { N: … } wrapping by hand. Item
// shapes are unchanged: a whole collection stored in one item is still a JSON
// string in one attribute (`rows`, `days`, …), read and written whole.
// ──────────────────────────────────────────────

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand, BatchWriteCommand, paginateScan,
} from '@aws-sdk/lib-dynamodb';
import { monthBefore } from './dates.js';
import { sleep } from './batch.js';

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  // An optional field left undefined is simply not written.
  marshallOptions: { removeUndefinedValues: true },
});

const TABLE_NAME = process.env.TABLE_NAME || 'ihsg-adl';
const now = () => new Date().toISOString();

// ── The few operations everything below is built from ──

const getItem = async key => (await client.send(new GetCommand({ TableName: TABLE_NAME, Key: { date: key } }))).Item || null;

const putItem = item => client.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));

/** Every item a scan finds, across all its pages. */
async function scanAll(params = {}) {
  const items = [];
  for await (const page of paginateScan({ client }, { TableName: TABLE_NAME, ...params })) items.push(...(page.Items || []));
  return items;
}

/** Every item whose key starts with `prefix` (`sent#`, `ma200w#`, `ff#`). Reads the whole table: a scan. */
const scanPrefix = prefix => scanAll({
  FilterExpression: 'begins_with(#d, :p)',
  ExpressionAttributeNames: { '#d': 'date' },
  ExpressionAttributeValues: { ':p': prefix },
});

/**
 * BatchWriteItem for any number of requests: 25 at a time, and the writes
 * DynamoDB hands back under load (UnprocessedItems) are retried with a growing
 * pause. Throws if some still aren't written, so a refresh never reports
 * success over missing rows.
 */
async function batchWrite(requests, what = 'items') {
  for (let i = 0; i < requests.length; i += 25) {
    let pending = requests.slice(i, i + 25);
    for (let attempt = 0; pending.length; attempt++) {
      if (attempt > 5) throw new Error(`${what}: ${pending.length} writes still unprocessed after retries`);
      if (attempt) await sleep(200 * 2 ** attempt);
      const result = await client.send(new BatchWriteCommand({ RequestItems: { [TABLE_NAME]: pending } }));
      pending = result.UnprocessedItems?.[TABLE_NAME] || [];
    }
  }
}

/** A JSON attribute read back, or `fallback` when the item or field is missing. */
const parsed = (item, field, fallback) => (typeof item?.[field] === 'string' ? JSON.parse(item[field]) : fallback);

const isNumber = v => typeof v === 'number' && !Number.isNaN(v);

// ── The daily breadth series ──

// Every field a daily row stores and /api/ad serves: one written by computeSeries
// but missing here is silently dropped on write and on read.
const DAILY_FIELDS = ['date', 'advances', 'declines', 'unchanged', 'spread', 'ratio', 'adLine', 'mcClellan', 'pctAdvancing', 'ihsg', 'ihsgOpen', 'ihsgHigh', 'ihsgLow', 'ihsgVolume',
  'above200', 'ma200Count', 'pctAbove200'];

export async function getAllData() {
  const items = await scanAll({
    ProjectionExpression: DAILY_FIELDS.map((f, i) => `#f${i}`).join(', '),
    ExpressionAttributeNames: Object.fromEntries(DAILY_FIELDS.map((f, i) => [`#f${i}`, f])),
    // Only daily breadth rows. Skips the locks and every whole-collection item,
    // none of which carries the daily fields this parser reads.
    FilterExpression: 'attribute_exists(advances)',
  });
  return items
    .map(item => Object.fromEntries(DAILY_FIELDS.map(f => [f, item[f] ?? null])))
    .filter(item => isNumber(item.advances)) // Filter out any malformed items
    .sort((a, b) => a.date.localeCompare(b.date));
}

// A daily record as stored. The index OHLC fields and pctAdvancing are
// optional — only written when present (older rows / partial coverage).
function dailyItem(r) {
  const item = {};
  for (const f of DAILY_FIELDS) {
    if (f === 'date') item.date = r.date;
    else if (isNumber(r[f])) item[f] = r[f];
  }
  return item;
}

export async function batchPutData(records) {
  await batchWrite(records.map(r => ({ PutRequest: { Item: dailyItem(r) } })), 'breadth rows');
}

/** Delete items by key (dropped phantom/holiday days, stale month or session items). */
export async function deleteDates(dates) {
  await batchWrite(dates.filter(Boolean).map(date => ({ DeleteRequest: { Key: { date } } })), 'deletes');
}

// ── Valuation ──
// The whole ranking lives in ONE item as a JSON string. It is read and written
// whole, never queried by ticker, so a row per ticker would only add scan cost.
// ponytail: ~500 tickers ≈ 120KB against DynamoDB's 400KB item limit. Split by
// sector, or move to S3, if the universe grows past roughly 1,500 names.
const VALUATION_KEY = '_valuation';

export async function putValuation(rows, attempted, multiples = null) {
  await putItem({
    date: VALUATION_KEY,
    updatedAt: now(),
    // How many tickers were tried, so the page can report what fell out
    // rather than silently showing only the names that valued.
    attempted,
    rows: JSON.stringify(rows),
    // P/E and P/BV against the sector median ({ rows, sectors }), from the same
    // run. Wider than the ranking: measured 2026-12-08, 588 companies against
    // 372, ~145KB beside the ranking's ~90KB, under the 400KB item limit.
    multiples: multiples ? JSON.stringify(multiples) : undefined,
  });
}

export async function getValuation() {
  const item = await getItem(VALUATION_KEY);
  if (typeof item?.rows !== 'string') return { updatedAt: null, attempted: 0, rows: [], multiples: null };
  return {
    updatedAt: item.updatedAt || null,
    attempted: item.attempted ?? 0,
    rows: parsed(item, 'rows', []),
    // Absent on an item written before the multiples existed.
    multiples: parsed(item, 'multiples', null),
  };
}

// ── The index priced as one company ──
// One item: the latest reading in full (sectors and all) and the history as
// compact rows, one per session ([date, close, pe, pb, worthRatio], ~50 bytes,
// so decades fit). Read whole beside `_valuation`; a scan over a key prefix,
// as sentiment does, would read the whole table on every page load.
const INDEX_VALUATION_KEY = '_valindex';

export async function getIndexValuation() {
  const item = await getItem(INDEX_VALUATION_KEY);
  return { latest: parsed(item, 'latest', null), history: parsed(item, 'history', []) };
}

export async function putIndexValuation(latest, history) {
  await putItem({ date: INDEX_VALUATION_KEY, updatedAt: now(), latest: JSON.stringify(latest), history: JSON.stringify(history) });
}

// ── IHSG closes Yahoo left empty ──
// { date: close } for sessions whose ^JKSE bar came without a close and was
// filled from Yahoo's quote (parseChart in scrapers/yahoo.js), so the session
// survives later refreshes even if Yahoo never repairs the bar. One small item.
const INDEX_CLOSES_KEY = '_ihsgcloses';

export async function getIndexCloses() {
  return parsed(await getItem(INDEX_CLOSES_KEY), 'closes', {});
}

export async function putIndexCloses(closes) {
  await putItem({ date: INDEX_CLOSES_KEY, updatedAt: now(), closes: JSON.stringify(closes) });
}

// ── Sentiment ──
// One item PER DAY, like the daily breadth rows, but under a distinct key
// prefix (`sent#YYYY-MM-DD`) so it can never collide with — or be clobbered
// by — the breadth refresh's full-item PutItem overwrite of the plain `date`
// key for that same calendar day.
const SENTIMENT_PREFIX = 'sent#';

export async function putSentiment({ date, score, label, summary, headlineCount, source = 'live', method = 'tape', events = [] }) {
  await putItem({
    date: `${SENTIMENT_PREFIX}${date}`,
    day: date,
    score,
    label: label || '',
    summary: summary || '',
    headlineCount,
    // 'live' = same-day RSS headlines (the daily pipeline); 'backfill' =
    // retrospective search-engine results (see backfill-sentiment.js). Kept
    // distinct because the two aren't scored from equivalent input — a
    // backfilled day draws on whatever a search index still has, not the
    // full same-day news cycle.
    source,
    // Which question the score answers ('tape' | 'beyond-tape', see METHOD in
    // scrapers/sentiment.js). Readings from before the field are 'tape'.
    method,
    // The events behind the score, as JSON (a few hundred bytes).
    events: JSON.stringify(events || []),
    updatedAt: now(),
  });
}

function parseEvents(json) {
  if (!json) return [];
  try { const v = JSON.parse(json); return Array.isArray(v) ? v : []; } catch { return []; }
}

export async function getAllSentiment() {
  return (await scanPrefix(SENTIMENT_PREFIX))
    .map(item => ({
      date: item.day,
      score: item.score,
      label: item.label || '',
      summary: item.summary || '',
      headlineCount: item.headlineCount ?? null,
      source: item.source || 'live',
      method: item.method || 'tape',
      events: parseEvents(item.events),
      updatedAt: item.updatedAt || null,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

// ── 200-Week MA ──
// Two different shapes for two different questions, mirroring the two
// patterns already established above:
//   - "how has the market read over time?" -> one small item PER DAY
//     (`ma200w#YYYY-MM-DD`, same prefix scheme as Sentiment), just a few
//     numbers each, scanned and kept forever — cheap even after years.
//   - "which stocks are near their line TODAY?" -> one single item
//     (`_ma200w_latest`, same pattern as Valuation's `_valuation`), holding
//     the full per-ticker table, overwritten on every refresh. There is no
//     reason to pay to store (and re-scan) a ~850-row table every day when
//     only the latest one is ever shown.
const MA200W_PREFIX = 'ma200w#';
const MA200W_SNAPSHOT_KEY = '_ma200w_latest';

// pctAboveW (share of the IHSG's weight above its line) is null on days the
// backfill wrote: it had no index weights for them.
export async function putMa200wDaily({ date, universeCount, pctNear, pctBelow, pctAboveW = null }) {
  await putItem({ date: `${MA200W_PREFIX}${date}`, day: date, universeCount, pctNear, pctBelow, ...(pctAboveW != null ? { pctAboveW } : {}) });
}

export async function getAllMa200wDaily() {
  return (await scanPrefix(MA200W_PREFIX))
    .map(item => ({ date: item.day, universeCount: item.universeCount, pctNear: item.pctNear, pctBelow: item.pctBelow, pctAboveW: item.pctAboveW ?? null }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

// `ihsg`: the index against its own line, week by week since its first full
// 200 weeks ([[date, close, line, pct]], ~700 rows, ~25KB), beside the rows.
export async function putMa200wSnapshot(rows, ihsg = null) {
  await putItem({ date: MA200W_SNAPSHOT_KEY, updatedAt: now(), rows: JSON.stringify(rows), ...(ihsg ? { ihsg: JSON.stringify(ihsg) } : {}) });
}

export async function getMa200wSnapshot() {
  const item = await getItem(MA200W_SNAPSHOT_KEY);
  return { updatedAt: item?.updatedAt || null, rows: parsed(item, 'rows', []), ihsg: parsed(item, 'ihsg', []) };
}

// ── Index movers ──
// One item, like Valuation: the whole trailing year of per-session
// attributions (scrapers/movers.js) is recomputed on every breadth refresh and
// read whole. ~252 sessions × 10 movers ≈ 130KB against DynamoDB's 400KB item
// limit — a window much past two years needs one item per day instead.
const MOVERS_KEY = '_movers';

export async function putMovers(days, floatAsOf) {
  await putItem({
    date: MOVERS_KEY,
    updatedAt: now(),
    // Which free-float table the weights came from, so the page can say so.
    floatAsOf: floatAsOf || '',
    rows: JSON.stringify(days),
  });
}

export async function getMovers() {
  const item = await getItem(MOVERS_KEY);
  return { updatedAt: item?.updatedAt || null, floatAsOf: item?.floatAsOf || null, rows: parsed(item, 'rows', []) };
}

// ── Index movers, every constituent per session (for date ranges) ──
// `_movers` above holds each session's top five, for the hover. A date range
// needs every stock's points on every session (~400 a day move the index by
// 0.01 pts or more), ~1MB a year — so it is stored a month per item
// (`movers#YYYY-MM`, ~100-200KB), overwritten with the window on every
// refresh. A range request reads only the months it spans.
const MOVERS_MONTH_PREFIX = 'movers#';

export async function putMoversMonths(days) {
  const byMonth = new Map();
  for (const d of days) {
    const month = d.date.slice(0, 7);
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month).push(d);
  }
  const updatedAt = now();
  for (const [month, rows] of byMonth) {
    await putItem({ date: `${MOVERS_MONTH_PREFIX}${month}`, updatedAt, days: JSON.stringify(rows) });
  }
  // The window slides a session a day, so the month it just left is stale:
  // drop it (and the one before, in case a refresh was missed) rather than
  // let a range request read a month no longer recomputed.
  const first = [...byMonth.keys()].sort()[0];
  if (first) {
    const gone = monthBefore(first);
    await deleteDates([`${MOVERS_MONTH_PREFIX}${gone}`, `${MOVERS_MONTH_PREFIX}${monthBefore(gone)}`]);
  }
}

/** Every stored session in the given months (YYYY-MM), in no particular order. */
export async function getMoversDays(months) {
  const items = await Promise.all(months.map(month => getItem(`${MOVERS_MONTH_PREFIX}${month}`)));
  return items.flatMap(item => parsed(item, 'days', []));
}

// ── Sectors ──
// One item: { code: Yahoo sector } for the whole listing, written by the
// valuation job (which already asks Yahoo for every ticker's profile) and read
// by the breadth refresh, for the sector heatmap and the rotation map. Each
// run MERGES into the last, so a night where Yahoo's search answers for fewer
// codes cannot shrink the map.
const SECTORS_KEY = '_sectors';

export async function getSectors() {
  return parsed(await getItem(SECTORS_KEY), 'sectors', {});
}

export async function putSectors(fresh) {
  const merged = { ...await getSectors(), ...fresh };
  await putItem({ date: SECTORS_KEY, updatedAt: now(), sectors: JSON.stringify(merged) });
  return Object.keys(merged).length;
}

// ── Company names ──
// One item: { code: name } as Yahoo gives it, from the same profile call as
// the sector, merged the same way. Read by the public expose archive, which
// lists companies the valuation can't value (a name needs only a profile).
const NAMES_KEY = '_names';

export async function getNames() {
  return parsed(await getItem(NAMES_KEY), 'names', {});
}

export async function putNames(fresh) {
  const merged = { ...await getNames(), ...fresh };
  await putItem({ date: NAMES_KEY, updatedAt: now(), names: JSON.stringify(merged) });
  return Object.keys(merged).length;
}

// ── Session ledger ──
// Every stock's close and running volume/value on every session of the
// trailing year (scrapers/ledger.js), one item per session (`day#YYYY-MM-DD`,
// ~45KB), plus one index item (`_ledger`) listing the sessions. Rewritten in
// full on every breadth refresh. A range reads `_ledger` and two day items.
//
// The running totals start at the window's first bar, which slides a session
// a day, so totals from two different refreshes don't subtract. Each day item
// carries the `origin` it was summed from; a read that catches a refresh half
// written sees two origins and says so rather than answer wrong.
const LEDGER_KEY = '_ledger';
const LEDGER_PREFIX = 'day#';

async function getLedgerIndex() {
  const item = await getItem(LEDGER_KEY);
  if (typeof item?.dates !== 'string') return null;
  return { origin: item.origin, dates: JSON.parse(item.dates) };
}

/** days: Map(date → { ticker: [close, cumVol, cumValue, ageDays] }), ascending. */
export async function putLedger(days) {
  const dates = [...days.keys()].sort();
  if (!dates.length) return;
  const origin = dates[0];
  const previous = await getLedgerIndex();
  const updatedAt = now();
  await batchWrite(dates.map(date => ({
    PutRequest: { Item: { date: `${LEDGER_PREFIX}${date}`, origin, updatedAt, stocks: JSON.stringify(days.get(date)) } },
  })), 'ledger sessions');
  // The index goes last: until it lands, readers keep the old calendar.
  await putItem({ date: LEDGER_KEY, origin, updatedAt, dates: JSON.stringify(dates) });
  // Sessions the window has slid past.
  const keep = new Set(dates);
  const gone = (previous?.dates || []).filter(d => !keep.has(d));
  if (gone.length) await deleteDates(gone.map(d => `${LEDGER_PREFIX}${d}`));
}

/**
 * The ledger's two ends for a range: { dates, base, end } where base/end are
 * { date, stocks } — or { dates } alone when the caller's span picks nothing,
 * null before the first refresh, and { stale: true } mid-refresh.
 */
export async function getLedger(pickSpan) {
  const index = await getLedgerIndex();
  if (!index) return null;
  const span = pickSpan(index.dates);
  if (!span) return { dates: index.dates };
  const [base, end] = await Promise.all([getItem(`${LEDGER_PREFIX}${span.base}`), getItem(`${LEDGER_PREFIX}${span.to}`)]);
  if (!base || !end || base.origin !== index.origin || end.origin !== index.origin) return { stale: true };
  return { dates: index.dates, span, base: JSON.parse(base.stocks), end: JSON.parse(end.stocks) };
}

// Before the ledger: each session's top 20 a month per item (`top#YYYY-MM`).
// No longer written; read only until the first refresh writes the ledger.
// The leftover items can be deleted once it has.
export async function getTopDay(date) {
  return parsed(await getItem(`top#${date.slice(0, 7)}`), 'days', {})[date] || null;
}

// ── Free-float snapshots ──
// One item PER RUN of the monthly freefloat job (`ff#YYYY-MM-DD`, same prefix
// scheme as Sentiment), each holding the whole listing's ratios as JSON
// (~12KB). Kept forever: together they are the dated float history the
// index-movers estimate weights past sessions by.
const FLOAT_PREFIX = 'ff#';

export async function putFloatSnapshot({ date, floats, attempted }) {
  await putItem({ date: `${FLOAT_PREFIX}${date}`, day: date, attempted, floats: JSON.stringify(floats), updatedAt: now() });
}

export async function getFloatSnapshots() {
  return (await scanPrefix(FLOAT_PREFIX))
    .map(item => ({ date: item.day, floats: JSON.parse(item.floats) }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

// ── Generic short-lived lock (TTL-gated conditional PutItem) ──
// Same primitive serves two different jobs: a mutex (block a second run while
// one is in flight) and a cooldown (block rapid repeats even sequentially).
async function acquireLock(key, ttlMs) {
  const at = Date.now();
  try {
    await client.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: { date: key, lockedAt: at, ttl: at + ttlMs },
      ConditionExpression: 'attribute_not_exists(#d) OR #t < :cutoff',
      ExpressionAttributeNames: { '#d': 'date', '#t': 'lockedAt' },
      ExpressionAttributeValues: { ':cutoff': at - ttlMs },
    }));
    return true;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return false; // Lock already held
    throw err;
  }
}

async function releaseLock(key) {
  await client.send(new DeleteCommand({ TableName: TABLE_NAME, Key: { date: key } }));
}

// ── Bandarmology ──
// Written by the job on the openclaw server (jobs/bandarmology/), never by the
// Lambda: the broker data comes from Stockbit, which needs a personal login.
// Two shapes, like Trend Line: one summary item (`_bandarmology`, the screener,
// ~100 rows ≈ 25KB) and one item per stock (`bm#CODE`, its chart series,
// ~130 sessions ≈ 15KB) so a stock page reads only its own history.
const BANDAR_KEY = '_bandarmology';
const BANDAR_PREFIX = 'bm#';

export async function putBandarmology({ asOf, rows, attempted }, seriesByCode) {
  const updatedAt = now();
  await batchWrite(Object.entries(seriesByCode).map(([code, series]) => ({
    PutRequest: { Item: { date: BANDAR_PREFIX + code, updatedAt, series: JSON.stringify(series) } },
  })), 'bandarmology stock items');
  // The summary last, so the page never lists a stock whose series isn't stored.
  await putItem({ date: BANDAR_KEY, updatedAt, asOf, attempted, rows: JSON.stringify(rows) });
}

export async function getBandarmology() {
  const item = await getItem(BANDAR_KEY);
  if (typeof item?.rows !== 'string') return { updatedAt: null, asOf: null, attempted: 0, rows: [] };
  return { updatedAt: item.updatedAt || null, asOf: item.asOf || null, attempted: item.attempted ?? 0, rows: JSON.parse(item.rows) };
}

export async function getBandarmologyStock(code) {
  const item = await getItem(BANDAR_PREFIX + code);
  if (typeof item?.series !== 'string') return null;
  return { updatedAt: item.updatedAt || null, series: JSON.parse(item.series) };
}

// ── Market foreign flow ──
// Also written by the bandarmology job: every covered stock's net foreign
// value and close for each session (foreignMonths in scrapers/bandarmology.js),
// one item per month (`fflow#YYYY-MM`, ~500 stocks × ~22 sessions ≈ 250KB),
// read by the Market Map's range route. The job may only put items, so old
// months are left in place; each day is self-contained, so they stay correct.
const FOREIGN_MONTH_PREFIX = 'fflow#';
const ITEM_LIMIT = 390 * 1024;

export async function putForeignMonths(months) {
  const updatedAt = now();
  for (const [month, days] of Object.entries(months)) {
    const body = JSON.stringify(days);
    if (body.length > ITEM_LIMIT) throw new Error(`foreign flow ${month}: ${body.length} bytes, over DynamoDB's item limit`);
    await putItem({ date: FOREIGN_MONTH_PREFIX + month, updatedAt, days: body });
  }
}

/** The months asked for, merged: { date: { CODE: [netM, close] } }. */
export async function getForeignDays(months) {
  const items = await Promise.all(months.map(month => getItem(FOREIGN_MONTH_PREFIX + month)));
  return Object.assign({}, ...items.map(item => parsed(item, 'days', {})));
}

// ── Refresh Lock — prevents two overlapping full-universe A/D scrapes ──
const LOCK_KEY = '_refresh_lock';
const LOCK_TTL_MS = 30 * 60 * 1000; // 30 minutes

export const acquireRefreshLock = () => acquireLock(LOCK_KEY, LOCK_TTL_MS);
export const releaseRefreshLock = () => releaseLock(LOCK_KEY);

// ── Valuation Lock — the valuation run is its own ~500s job (three Yahoo calls
// per ticker); block overlapping runs the same way as the breadth scrape ──
const VALUATION_LOCK_KEY = '_valuation_lock';
const VALUATION_LOCK_TTL_MS = 45 * 60 * 1000;

export const acquireValuationLock = () => acquireLock(VALUATION_LOCK_KEY, VALUATION_LOCK_TTL_MS);
export const releaseValuationLock = () => releaseLock(VALUATION_LOCK_KEY);

// ── Sentiment cooldown — each refresh is a billed LLM call. This blocks rapid
// repeats (accidental or deliberate); 5 minutes is well under the once-a-day
// cadence the reading actually needs.
const SENTIMENT_LOCK_KEY = '_sentiment_lock';
const SENTIMENT_COOLDOWN_MS = 5 * 60 * 1000;

export const acquireSentimentCooldown = () => acquireLock(SENTIMENT_LOCK_KEY, SENTIMENT_COOLDOWN_MS);
export const releaseSentimentCooldown = () => releaseLock(SENTIMENT_LOCK_KEY);

export { TABLE_NAME };
