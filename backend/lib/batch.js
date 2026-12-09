// ──────────────────────────────────────────────
// Polite batching for the scrapers: a few requests at once, then a pause, so
// Yahoo and stockanalysis.com never see a burst from one IP. Every job that
// walks the whole listing goes through here.
// ──────────────────────────────────────────────

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Hand `items` to `fn` a batch of `size` at a time, pausing `delayMs` between
 * batches (never after the last). `fn(batch, offset)` may be async; the next
 * batch waits for it, so a caller can fold each batch's results as it goes.
 */
export async function forEachBatch(items, { size, delayMs = 0 }, fn) {
  for (let i = 0; i < items.length; i += size) {
    await fn(items.slice(i, i + size), i);
    if (delayMs && i + size < items.length) await sleep(delayMs);
  }
}
