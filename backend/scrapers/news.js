// ──────────────────────────────────────────────
// News Scraper (multiple Indonesian financial RSS feeds)
// ──────────────────────────────────────────────
// idx.co.id blocks server-side fetches (see tickers.js); these feeds don't
// block a plain `curl` from a residential IP either — but CNBC's DID 403 the
// deployed Lambda (AWS datacenter IPs score worse with Cloudflare bot
// detection), so fetchOneFeed() spoofs a browser User-Agent, same as yahoo.js.
//
// Three sources, not one — verified individually (plain curl, then confirmed
// CNBC's 403 in prod, see CLAUDE.md): CNBC's feed is general "Market" news
// (mixes genuine market items with unrelated stories, disasters/how-tos);
// Kontan's `investasi` feed is the most directly on-topic (ticker moves,
// IHSG levels, foreign net buy/sell); Detik Finance is general economy/finance.
// Multiple sources also means one outlet 403ing or going down for a day (as
// CNBC did) degrades the reading instead of silently killing it — each
// source fails independently in fetchHeadlines(), so partial coverage beats
// none. Bisnis.com and idx.co.id-style Cloudflare JS challenges (not just a
// UA check) can't be fetched server-side at all — skipped, not a bug.
//
// Backfill: investigated whether history could be pulled from the Wayback
// Machine's CDX index for these feed URLs. CNBC's feed has only ~11 snapshots
// over the past year (roughly monthly, not daily) — far too sparse for a
// meaningful "one point per trading day" series, so no backfill is done; the
// trend line starts thin from first deploy and grows one point per day.

import { XMLParser } from 'fast-xml-parser';
import { decodeHTML } from 'entities';
import { wibDateString } from '../lib/dates.js';

const RSS_SOURCES = [
  'https://www.cnbcindonesia.com/market/rss',
  'https://investasi.kontan.co.id/rss',
  'https://finance.detik.com/rss',
];

// Parsing: fast-xml-parser reads the feed as XML (CDATA, nesting, attributes and
// the XML entities handled as a real parser does, not by pattern), and the
// `entities` package decodes the HTML entities the CMS leaves inside
// <description> (&nbsp;, &#8217;…), which XML rightly leaves alone in CDATA.
const xml = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,     // a headline that looks like a number stays text
  trimValues: true,
  isArray: name => name === 'item',
});

// A tag's text, whatever shape the parser gave it (a string, or an object
// when the feed put raw markup in it), as one line of plain text. Newlines and
// markup are flattened: titles feed straight into a numbered list in the
// sentiment prompt, and a raw newline there would let one crafted headline pass
// for extra entries. <description> carries a leading <img/> in all three feeds.
function plainText(value) {
  const raw = typeof value === 'string' ? value : value?.['#text'] ?? '';
  return decodeHTML(String(raw).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parseDate(raw) {
  const d = raw ? new Date(raw) : null;
  return d && !isNaN(d) ? d : null;
}

/** Pure parser (exported for tests) — title/link/pubDate out of an RSS feed.
 * All three feeds also carry a one-sentence <description> (the publisher's own
 * summary, not the full article body) — folded into `title` as "title —
 * description" so a bare headline like "IHSG Turun 1,59%" gets the magnitude/
 * cause context needed to judge how material the move actually is, without a
 * second field for every downstream consumer (mergeHeadlines, the LLM prompt)
 * to know about. Not a feed (an error page, markup that won't parse): no items. */
export function parseRssItems(feed) {
  let doc;
  try { doc = xml.parse(feed); } catch { return []; }
  return (doc?.rss?.channel?.item || [])
    .map(item => {
      const title = plainText(item.title);
      const description = plainText(item.description);
      return {
        title: description ? `${title} — ${description}` : title,
        link: plainText(item.link),
        pubDate: parseDate(plainText(item.pubDate)),
      };
    })
    .filter(h => h.title);
}

async function fetchOneFeed(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseRssItems(await res.text());
}

/** Pure (exported for tests) — dedupe by exact title (case-insensitive; the
 * same story often runs on more than one outlet) and sort newest first, so a
 * downstream MAX_HEADLINES cap keeps the freshest items across all sources
 * rather than whichever source happened to be fetched/listed first. */
export function mergeHeadlines(lists) {
  const headlines = [];
  const seenTitles = new Set();
  for (const list of lists) {
    for (const h of list) {
      const key = h.title.toLowerCase();
      if (seenTitles.has(key)) continue;
      seenTitles.add(key);
      headlines.push(h);
    }
  }
  return headlines.sort((a, b) => (b.pubDate || 0) - (a.pubDate || 0));
}

export async function fetchHeadlines() {
  const results = await Promise.allSettled(RSS_SOURCES.map(fetchOneFeed));

  const lists = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      console.error(`Sentiment: news source failed, continuing without it (${RSS_SOURCES[i]}):`, r.reason?.message || r.reason);
      return;
    }
    lists.push(r.value);
  });
  if (lists.length === 0) throw new Error('All news sources failed');

  return mergeHeadlines(lists);
}

export function filterToday(headlines, today = wibDateString()) {
  return headlines.filter(h => h.pubDate && wibDateString(h.pubDate) === today);
}
