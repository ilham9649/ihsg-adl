// ──────────────────────────────────────────────
// CDN cache — how long the API's answers live, and clearing them after a write
// ──────────────────────────────────────────────
// Every dataset changes only when a job writes it (breadth ~17:05 WIB, valuation
// ~18:00, Bandarmology ~18:50, sentiment 22:00, free floats monthly), so a
// successful answer can stay at the CloudFront edge for a day: the job that
// changes the data clears the cache when it is done. That keeps every visit off
// the Lambda (a cold /api/ad is ~4s) without ever serving yesterday's data for
// long.
//
// Clearing is one `/api/*` invalidation per job run (a wildcard counts as one
// path; ~120 a month against CloudFront's 1,000 free). It needs
// CLOUDFRONT_DISTRIBUTION_ID and cloudfront:CreateInvalidation; without either
// it logs and returns, because the data is already written — the cost is only
// that the edge keeps the old answer until it expires.

import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';

// A day at the edge (CloudFront's max_ttl must allow it), a minute in the
// browser so a reader who reloads after a job sees the new data quickly.
export const CACHE_DAY = 'public, max-age=60, s-maxage=86400';
// "Nothing on record yet" for a date may be answered properly an hour later
// (the 18:30 Bandarmology job, a session not yet folded in), so it stays short.
export const CACHE_SHORT = 'public, max-age=300';
// An answer read from something no job of ours writes (the public expose
// bucket), so nothing clears it: an hour at the edge.
export const CACHE_HOUR = 'public, max-age=300, s-maxage=3600';

let client = null;

/** Clears every cached API answer. Never throws: the caller's data is written
 * either way, and a failed clear must not fail the job. Returns true if the
 * invalidation was accepted. */
export async function invalidateApiCache(reason) {
  const id = process.env.CLOUDFRONT_DISTRIBUTION_ID;
  if (!id) {
    console.log(`CDN: no CLOUDFRONT_DISTRIBUTION_ID, cache not cleared after ${reason}`);
    return false;
  }
  try {
    client ||= new CloudFrontClient({ region: 'us-east-1' }); // CloudFront's API lives in us-east-1
    const out = await client.send(new CreateInvalidationCommand({
      DistributionId: id,
      InvalidationBatch: {
        CallerReference: `${reason}-${Date.now()}`,
        Paths: { Quantity: 1, Items: ['/api/*'] },
      },
    }));
    console.log(`CDN: cleared /api/* after ${reason} (${out.Invalidation?.Id})`);
    return true;
  } catch (err) {
    console.error(`CDN: could not clear /api/* after ${reason}: ${err.name}: ${err.message}`);
    return false;
  }
}
