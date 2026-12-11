// ──────────────────────────────────────────────
// S3 — listing a bucket prefix
// ──────────────────────────────────────────────
// The public expose archive is read from the research bucket on request
// (scrapers/expose.js makes it a list). ~10,700 keys is ~11 list calls of
// 1,000, a second or two; the answer then sits at the CloudFront edge.
// Needs s3:ListBucket on the bucket for the prefix (infrastructure repo).

import { S3Client, paginateListObjectsV2 } from '@aws-sdk/client-s3';

let client = null;

/** Every object under `prefix`: [{ key, size, modified (ISO) }]. */
export async function listObjects(bucket, prefix) {
  client ||= new S3Client({ region: process.env.AWS_REGION || 'ap-southeast-1' });
  const out = [];
  for await (const page of paginateListObjectsV2({ client }, { Bucket: bucket, Prefix: prefix })) {
    for (const o of page.Contents || []) out.push({ key: o.Key, size: o.Size, modified: o.LastModified?.toISOString() ?? null });
  }
  return out;
}
