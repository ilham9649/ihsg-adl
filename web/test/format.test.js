// Tests for the page formatters (src/lib/format.js): pure, so they run in Node.
//   cd web && npm test
import { test } from 'node:test';
import { strictEqual } from 'node:assert';
import {
  whole, fixed, signed, pct, pctOf, compact, times, rupiahFlow, ordinal, dateText, dayText, spanText, MINUS, NONE,
} from '../src/lib/format.js';

test('numbers: grouping, a true minus sign, a dash for no value', () => {
  strictEqual(whole(1234.6), '1,235');
  strictEqual(fixed(5352.624, 2), '5,352.62');
  strictEqual(signed(-3.14), `${MINUS}3.1`);
  strictEqual(signed(2.5, 1, ' pts'), '+2.5 pts');
  strictEqual(pct(1.234), '+1.2%');
  strictEqual(pctOf(-0.0123), `${MINUS}1.2%`);
  for (const f of [whole, fixed, signed, pct, pctOf, compact, times, rupiahFlow]) {
    strictEqual(f(null), NONE);
    strictEqual(f(NaN), NONE);
  }
});

test('compact: short for big numbers, signed for a flow', () => {
  strictEqual(compact(1.234e12), '1.2T');
  strictEqual(compact(-3.4e11), `${MINUS}340B`);
  strictEqual(compact(5.6e7), '56M');
  strictEqual(compact(840.21e6, { digits: 2 }), '840.21M');
  strictEqual(compact(2.5e9, { sign: true }), '+2.5B');
  strictEqual(compact(0, { sign: true }), '0');
  strictEqual(rupiahFlow(-3.4e11), `${MINUS}Rp 340B`);
  strictEqual(rupiahFlow(1.2e12), '+Rp 1.2T');
});

test('multiples and ordinals', () => {
  strictEqual(times(9.43), '9.4×');
  strictEqual(times(1.144, 2), '1.14×');
  strictEqual(times(1240.4), '1,240×');
  strictEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal).join(' '),
    '1st 2nd 3rd 4th 11th 12th 13th 21st 22nd 23rd 101st 111th');
});

test('dates: a calendar day never moves with the time zone', () => {
  strictEqual(dateText('2026-11-12'), '12 Nov 2026');
  strictEqual(dateText('2026-01-01'), '1 Jan 2026');
  strictEqual(dayText('2026-11-12').includes('12 November 2026'), true);
  strictEqual(spanText('2026-10-01', '2026-10-28'), '1 Oct – 28 Oct 2026');
  strictEqual(spanText('2025-12-20', '2026-01-09'), '20 Dec 2025 – 9 Jan 2026');
  strictEqual(dateText(null), NONE);
});
