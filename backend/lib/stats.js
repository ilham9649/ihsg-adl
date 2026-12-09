// ──────────────────────────────────────────────
// Small statistics, shared by the backend, the research scripts and the pages
// (the browser imports this file too, so: pure, no dependencies).
//
// Kept here rather than taken from a library on purpose: LPM matches Bandar
// Metrics' published values on 186 stocks with numpy's linear percentile, and
// the indicators match Yahoo's own figures. A library's percentile or EMA can
// interpolate or seed differently and quietly change published numbers. If
// one ever replaces these, re-run the LPM fixture test and compare the pages.
// ──────────────────────────────────────────────

export const mean = values => values.reduce((s, x) => s + x, 0) / values.length;

/** Sample standard deviation (divides by n − 1). */
export function sd(values) {
  const m = mean(values);
  return Math.sqrt(values.reduce((s, x) => s + (x - m) ** 2, 0) / (values.length - 1));
}

/** The middle value; the mean of the two middle values for an even count. Null for none. */
export function median(values) {
  if (!values?.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Linear-interpolated percentile (numpy's default), p in 0..100. NaN for none. */
export function percentile(values, p) {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * p / 100;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/**
 * Exponential moving average, alpha = 2 / (span + 1), seeded with the first
 * value. A null leaves a null and restarts the average after it.
 */
export function ema(values, span) {
  const a = 2 / (span + 1);
  let prev = null;
  return values.map(v => {
    if (v == null) { prev = null; return null; }
    prev = prev == null ? v : a * v + (1 - a) * prev;
    return prev;
  });
}
