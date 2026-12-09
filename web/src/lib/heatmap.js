// ──────────────────────────────────────────────
// The session heatmap — every index stock as a block, sized by its index
// weight, coloured by its own move, grouped by sector. Inline SVG built from
// DOM nodes (tickers come from the API, never parsed as markup).
// ──────────────────────────────────────────────
import { hierarchy, treemap, treemapSquarify } from 'd3-hierarchy';
import { svgEl } from './shared.js';
import { pct } from './format.js';

// Diverging colour: red below zero, green above, paper-grey at zero, full
// strength at ±full% — 5 for a session (most moves sit well inside that), wider
// for a date range.
const NEG = [176, 57, 44], POS = [47, 107, 79], MID = [222, 214, 199];
function moveRgb(pct, full = 5) {
  const t = Math.max(-1, Math.min(1, (pct || 0) / full));
  const [a, b] = t < 0 ? [MID, NEG] : [MID, POS];
  const k = Math.abs(t) ** 0.7; // lift small moves off the grey
  return a.map((v, i) => Math.round(v + (b[i] - v) * k));
}
export function moveColor(pct, full = 5) { return `rgb(${moveRgb(pct, full).join(',')})`; }

// White labels vanish on the pale blocks near zero (~1.4:1 on the grey), so a
// block's label is ink or white, whichever contrasts more with its fill.
const luminance = rgb => {
  const [r, g, b] = rgb.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const INK_L = luminance([26, 23, 20]);
export function labelOnDark(pct, full = 5) {
  const l = luminance(moveRgb(pct, full));
  return (1.05) / (l + 0.05) >= (l + 0.05) / (INK_L + 0.05);
}

/**
 * Draw `stocks` ([ticker, pts, pct, weightBp, sector]) into `svg`, which is
 * W×H in its own units (it scales to its box); colour is full at ±`full`%. onHover(stock | null) reports
 * the block under the pointer.
 */
export function renderHeatmap(svg, stocks, { width = 1000, height = 520, full = 5, onHover = () => {} } = {}) {
  svg.replaceChildren();
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const rows = stocks.filter(s => s[3] > 0).map(s => ({ ticker: s[0], pts: s[1], pct: s[2], value: s[3], sector: s[4] || 'Other' }));
  if (!rows.length) return 0;

  // Sector blocks, then stocks inside them: a squarified treemap (d3-hierarchy,
  // the classic aspect ratio of 1), biggest first. A sector big enough for a
  // heading keeps a band at its top for it.
  const HEAD = 15;
  const hasHead = node => node.depth === 1 && node.x1 - node.x0 > 60 && node.y1 - node.y0 > 40;
  const bySector = new Map();
  for (const r of rows) {
    if (!bySector.has(r.sector)) bySector.set(r.sector, []);
    bySector.get(r.sector).push(r);
  }
  const root = hierarchy({ children: [...bySector].map(([name, children]) => ({ name, children })) })
    .sum(d => d.value ?? 0)
    .sort((a, b) => b.value - a.value);
  treemap().tile(treemapSquarify.ratio(1)).size([width, height]).paddingTop(node => (hasHead(node) ? HEAD : 0))(root);

  const blocks = [];
  for (const sec of root.children || []) {
    const g = svgEl('g');
    const w = sec.x1 - sec.x0;
    if (hasHead(sec)) {
      const label = svgEl('text', { x: sec.x0 + 4, y: sec.y0 + 11, class: 'hm-sector' });
      // Cut to the block's width (~6.5px a character) so it never runs into the next.
      const fit = Math.floor((w - 8) / 6.5);
      const name = sec.data.name;
      label.textContent = name.length > fit ? name.slice(0, Math.max(1, fit - 1)) + '…' : name;
      g.appendChild(label);
    }
    for (const leaf of sec.children || []) {
      const r = leaf.data;
      const b = { x: leaf.x0, y: leaf.y0, w: leaf.x1 - leaf.x0, h: leaf.y1 - leaf.y0, item: r };
      const rect = svgEl('rect', {
        x: b.x + .5, y: b.y + .5, width: Math.max(0, b.w - 1), height: Math.max(0, b.h - 1),
        fill: moveColor(r.pct, full), class: 'hm-block',
      });
      g.appendChild(rect);
      if (b.w > 34 && b.h > 18) {
        const big = b.w > 70 && b.h > 42;
        const tone = labelOnDark(r.pct, full) ? '' : ' on-light';
        const t = svgEl('text', { x: b.x + b.w / 2, y: b.y + b.h / 2 + (b.h > 32 ? -2 : 4), class: (big ? 'hm-code big' : 'hm-code') + tone });
        t.textContent = r.ticker;
        g.appendChild(t);
        if (b.h > 32) {
          const p = svgEl('text', { x: b.x + b.w / 2, y: b.y + b.h / 2 + (big ? 16 : 11), class: 'hm-pct' + tone });
          p.textContent = pct(r.pct);
          g.appendChild(p);
        }
      }
      blocks.push({ ...b, rect });
    }
    svg.appendChild(g);
  }
  // Sector outlines on top, so the grouping reads at a glance.
  for (const sec of root.children || []) {
    svg.appendChild(svgEl('rect', { x: sec.x0, y: sec.y0, width: sec.x1 - sec.x0, height: sec.y1 - sec.y0, class: 'hm-sector-edge' }));
  }

  let active = null;
  const pick = e => {
    const box = svg.getBoundingClientRect();
    const px = (e.clientX - box.left) / box.width * width, py = (e.clientY - box.top) / box.height * height;
    const hit = blocks.find(b => px >= b.x && px < b.x + b.w && py >= b.y && py < b.y + b.h) || null;
    if (hit === active) return;
    active?.rect.classList.remove('lit');
    active = hit;
    active?.rect.classList.add('lit');
    onHover(hit ? hit.item : null);
  };
  svg.onpointermove = pick;
  svg.onpointerdown = pick;
  svg.onpointerleave = () => { active?.rect.classList.remove('lit'); active = null; onHover(null); };
  return rows.length;
}
