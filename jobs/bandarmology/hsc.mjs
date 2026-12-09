#!/usr/bin/env node
// Print the HSC list in force on a date as JSON: { from, tickers }.
// fetch_stockbit.py calls this so the HSC schedule lives in one place
// (backend/lib/ihsg-rules.js), not copied into the Python job.
//   node jobs/bandarmology/hsc.mjs 2026-11-14
import { hscEntryOn } from '../../backend/lib/ihsg-rules.js';
import { wibDateString } from '../../backend/lib/dates.js';

const date = process.argv[2] || wibDateString();
const current = hscEntryOn(date);
console.log(JSON.stringify({ from: current?.from ?? null, tickers: current?.tickers ?? [] }));
