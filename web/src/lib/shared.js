// Helpers every section shares: reading the API, the header's freshness pill,
// the sparkline, and building SVG from DOM nodes. Numbers and dates are in
// format.js, colours in palette.js.
import { dateText } from './format.js';
import { UP, DOWN, INK, alpha } from './palette.js';
import { daysBetween, wibDateString } from '../../../backend/lib/dates.js';

export const API_BASE = window.location.origin;

// The API answers in either the HTTP API v2 shape or the REST v1 shape, which
// double-wraps the body (see backend/index.js).
export async function getJson(path) {
  const res = await fetch(`${API_BASE}${path}`);
  const json = await res.json();
  return json.body && json.statusCode ? JSON.parse(json.body) : json;
}

// Calendar days between a YYYY-MM-DD date and today, in Jakarta time — the
// clock every job files its dates in.
export const ageInDays = date => daysBetween(date, wibDateString());

// The header pill: green when the data is current, red once it is older than
// `staleAfter` days (long enough to cover a weekend or a holiday).
export function setFreshness(date, { staleAfter = 4, label = 'Data' } = {}) {
  const el = document.getElementById('freshness');
  if (!el) return;
  if (!date) { el.textContent = 'No data'; el.dataset.state = ''; return; }
  const age = ageInDays(date);
  const stale = age > staleAfter;
  el.dataset.state = stale ? 'stale' : 'fresh';
  // Two parts, so a phone can drop the date and keep what matters: the age.
  // Stale, the pill says only how old ("Data 57d old") and keeps the date for
  // its tooltip: the full "Data 25 Sept 2026 · 57d old" crowded the section
  // nav off the header.
  const when = document.createElement('span');
  when.className = 'fresh-date';
  when.textContent = stale ? `${label} ` : `${label} ${dateText(date)}`;
  if (stale) el.replaceChildren(when, `${age}d old`);
  else el.replaceChildren(when);
  el.title = stale ? `The latest reading is from ${dateText(date)}, ${age} days ago — it has stopped updating.` : 'Up to date';
}

export function setFreshnessError(message) {
  const el = document.getElementById('freshness');
  if (!el) return;
  el.dataset.state = 'stale';
  el.textContent = 'Offline';
  el.title = message;
}

export function debounce(fn, ms = 200) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// An SVG element from DOM calls, never markup: svgEl('rect', { x: 0, class: 'a' }).
// Text that came from the API goes in with textContent afterwards.
const SVG = 'http://www.w3.org/2000/svg';
export function svgEl(name, attrs = {}) {
  const node = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

// A tiny inline-SVG sparkline: one path, coloured by whether the last value
// sits above or below `ref`.
// `invert` for readings where higher is worse (the share below a line);
// `color` for one with no good direction at all (a price multiple).
export function sparkline(svg, values, { ref = null, invert = false, color = null } = {}) {
  const vals = values.filter(v => v != null);
  svg.replaceChildren();
  if (vals.length < 2) return;
  const w = 84, h = 30, pad = 2;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (ref != null) { lo = Math.min(lo, ref); hi = Math.max(hi, ref); }
  if (lo === hi) { lo -= 1; hi += 1; }
  const x = i => pad + i * (w - 2 * pad) / (vals.length - 1);
  const y = v => pad + (h - 2 * pad) * (hi - v) / (hi - lo);
  if (ref != null) {
    svg.appendChild(svgEl('line', {
      x1: 0, x2: w, y1: y(ref), y2: y(ref),
      stroke: alpha(INK, 0.22), 'stroke-dasharray': '2 2', 'vector-effect': 'non-scaling-stroke',
    }));
  }
  const last = vals[vals.length - 1];
  const rising = ref != null ? last >= ref : last >= vals[0];
  const up = invert ? !rising : rising;
  const stroke = color || (up ? UP : DOWN);
  svg.appendChild(svgEl('path', {
    d: vals.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(''),
    fill: 'none', stroke, 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke',
  }));
  svg.appendChild(svgEl('circle', { cx: x(vals.length - 1), cy: y(last), r: 2, fill: stroke }));
}
