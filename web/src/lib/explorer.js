// ══════════════════════════════════════════════════════════════════
// Every company on one scale: one dot per company in a single swarm, placed by
// its figure in the measure's own units (P/E in ×, yield in %), on a log scale.
// The line through the swarm is the IHSG itself, priced as one company: left
// of it a company costs less than the index as a whole. A dot's area is its
// weight in the IHSG. One measure at a time (P/E, P/BV, dividend yield, or
// the price against its DCF value, where the line is the price); switching
// glides every dot to its new place. Picking a sector fades the rest and
// draws its median company as a second line. IHSG members by default
// (opts.all for the whole listing).
//
// Two earlier versions gave each sector its own row: first centred on the
// sector's median, then on a shared scale. Readers found the stacked rows
// odd either way; the sector comparison now lives in the company card and in
// the sector pick. Don't bring the rows back.
//
// Drawn in real pixels (viewBox = on-screen size, redrawn on resize) so the
// labels stay legible on a phone, like the sector rotation figure. Each
// company keeps one <circle> for the page's life, so a metric switch is a
// transition rather than a redraw. Names come from Yahoo: text only.
// ══════════════════════════════════════════════════════════════════
import { svgEl } from './shared.js';
import { times } from './format.js';

const HIT = 24;          // px: the pointer only has to be nearest, within this
const pctOf = (v, dp = 1) => v == null ? '—' : (v * 100).toFixed(dp) + '%';
const multiple = v => v + '×';
const percent = v => +(v * 100).toFixed(2) + '%';

// What places a company on each measure. `v` is its figure, or null when it
// has no place (`why` says why, for the count under the chart). Drawn on a
// log scale from `lo` to `hi`, a tick a doubling (`phone`: the ticks a phone
// labels); past either end a company is counted, not drawn. `ref` is the
// line every company is read against (the IHSG's own figure, or for DCF the
// price), `med` the sector median drawn once a sector is picked.
export const METRICS = {
  pe: {
    label: 'P/E', caption: "Price to earnings. The line is the IHSG's own P/E.",
    lo: 2.5, hi: 160, ticks: [5, 10, 20, 40, 80], phone: [5, 20, 80], fmt: multiple,
    ends: ['← cheaper', 'dearer →'], past: ['a P/E under 2.5×', 'a P/E over 160×'],
    v: c => (c.pe > 0 ? c.pe : null),
    ref: ix => (ix?.pe > 0 ? { v: ix.pe, label: `IHSG ${times(ix.pe)}` } : null),
    med: m => (m?.pe ? { v: m.pe, text: times(m.pe) } : null),
    why: c => (c.eps < 0 ? 'losing money' : 'no P/E'),
  },
  pb: {
    label: 'P/BV', caption: "Price to book value. The line is the IHSG's own P/BV.",
    lo: 0.125, hi: 16, ticks: [0.25, 0.5, 1, 2, 4, 8], phone: [0.25, 1, 4], fmt: multiple,
    ends: ['← cheaper', 'dearer →'], past: ['a P/BV under 0.125×', 'a P/BV over 16×'],
    v: c => (c.pb > 0 ? c.pb : null),
    ref: ix => (ix?.pb > 0 ? { v: ix.pb, label: `IHSG ${times(ix.pb, 2)}` } : null),
    med: m => (m?.pb ? { v: m.pb, text: times(m.pb, 2) } : null),
    why: c => (c.bvps < 0 ? 'negative book' : 'no P/BV'),
  },
  // A higher yield is the cheaper share, but the scale runs the way numbers
  // do: low on the left. The ends say which way pays more.
  dy: {
    label: 'Dividend yield', caption: "Dividends paid over a year, on today's price. The line is the IHSG's own yield.",
    lo: 0.0025, hi: 0.32, ticks: [0.005, 0.01, 0.02, 0.04, 0.08, 0.16], phone: [0.01, 0.04, 0.16], fmt: percent,
    ends: ['← pays less', 'pays more →'], past: ['a yield under 0.25%', 'a yield over 32%'],
    v: c => (c.dy > 0 ? c.dy : null),
    ref: ix => (ix?.dividendYield > 0 ? { v: ix.dividendYield, label: `IHSG ${pctOf(ix.dividendYield)}` } : null),
    med: m => (m?.dy ? { v: m.dy, text: pctOf(m.dy) } : null),
    why: c => (c.dy === 0 ? 'paying nothing' : 'no dividend record'),
  },
  // Against the company's own price, so the line is the price. Ticks read
  // like the table's "vs price": +100% is a DCF value twice the price.
  worth: {
    label: 'DCF', caption: 'Its DCF value against its own price. Left of the line, the price is below its DCF value.',
    lo: 0.25, hi: 4, ticks: [0.25, 0.5, 2, 4], phone: [0.25, 4],
    fmt: v => ({ 0.25: '+300%', 0.5: '+100%', 2: '−50%', 4: '−75%' })[v],
    ends: ['← cheaper', 'dearer →'], past: ['a DCF value over four times the price', 'a DCF value under a quarter of the price'],
    v: c => (c.fairValue > 0 && c.price > 0 ? c.price / c.fairValue : null),
    ref: () => ({ v: 1, label: 'At its price' }),
    med: () => null,
    why: c => (c.fairValue != null ? 'negative DCF' : 'no DCF'),
  },
};

/**
 * mount(svg, { onSelect, onHover, metrics }) → { draw(companies, opts), select(ticker), selected() }.
 * metrics: the measures it can place by, METRICS's shape (Valuation's by
 * default; the Trend Line page brings its own). A measure with `from(c)` gets
 * a trail: a thin line from that earlier figure to the dot, green when the
 * dot moved right, red when left.
 * companies: [{ ticker, name, sector, weight, med: { pe, pb, dy }, …figures }].
 * opts: { metric, index: { pe, pb, dividendYield } (the IHSG's own figures),
 *         sector (fade the rest, draw its median), query,
 *         all (the whole listing, not only IHSG members),
 *         pass (c → false fades a company the screen leaves out),
 *         range: { lo, hi } (the screen's bounds on this measure, in its
 *         units, either may be null: the sides they leave out are shaded) }.
 */
export function mount(svg, { onSelect = () => {}, onHover = () => {}, metrics = METRICS } = {}) {
  const layers = { grid: svgEl('g'), lines: svgEl('g'), tails: svgEl('g', { class: 'bx-tails' }), dots: svgEl('g', { class: 'bx-dots' }), labels: svgEl('g') };
  svg.append(layers.grid, layers.lines, layers.tails, layers.dots, layers.labels);
  const nodes = new Map();   // ticker → <circle>
  let state = null;          // last draw's inputs
  let placed = [];           // visible dots: { c, x, y, r }, left to right
  let selected = null, hovered = null;
  let bounds = [0, 0, 0];    // the plot's left, right and top, for the labels

  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

  function draw(companies, opts) {
    state = { companies, ...opts };
    const width = Math.max(280, Math.round(svg.getBoundingClientRect().width));
    const narrow = width < 640;
    const edge = 30;                           // each end: the count past the scale
    const plotL = edge, plotR = width - edge;
    const axisH = 46;                          // the scale along the top
    bounds = [plotL, plotR, axisH];
    const metric = metrics[opts.metric];
    // Log scale, clamped: a company past an end that is still drawn (picked,
    // or searched for) sits on the end, hollow.
    const lnLo = Math.log(metric.lo), lnHi = Math.log(metric.hi);
    const xOf = v => plotL + Math.max(0, Math.min(1, (Math.log(v) - lnLo) / (lnHi - lnLo))) * (plotR - plotL);
    const scale = narrow ? 0.8 : 1;
    const query = (opts.query || '').trim().toLowerCase();
    const matches = c => !query || c.ticker.toLowerCase().includes(query) || (c.name || '').toLowerCase().includes(query);
    const inSector = c => !opts.sector || c.sector === opts.sector;
    const passes = opts.pass || (() => true);
    // Past the scale's ends a company is counted, not drawn: drawn, they stack
    // into chains at the edge. The one picked, or searched for, still shows.
    const keepOff = c => c.ticker === selected || (query && matches(c));

    const dots = [];
    const missing = new Map();   // why → count, of those in the sector picked and the screen
    const past = [0, 0];         // counted past the left and right ends
    for (const c of companies) {
      if (!opts.all && c.weight == null && !keepOff(c)) continue;
      const v = metric.v(c);
      if (v == null) {
        if (inSector(c) && passes(c)) { const w = metric.why(c); missing.set(w, (missing.get(w) || 0) + 1); }
        continue;
      }
      const off = v < metric.lo || v > metric.hi;
      if (off && !keepOff(c)) { if (inSector(c) && passes(c)) past[v < metric.lo ? 0 : 1]++; continue; }
      const r = (c.weight != null ? 3 + Math.sqrt(c.weight) * 2.6 : 2.6) * scale;
      dots.push({ c, v, x: xOf(v), r, off, dim: !matches(c) || !inSector(c) || !passes(c) });
    }

    // Beeswarm: biggest first, so the heavyweights sit on the spine; each dot
    // takes the nearest height its placed neighbours leave free.
    const done = [];
    for (const d of dots.slice().sort((a, b) => b.r - a.r)) {
      const blocked = [];
      for (const o of done) {
        const reach = d.r + o.r + 1.5, dx = Math.abs(d.x - o.x);
        if (dx < reach) { const h = Math.sqrt(reach * reach - dx * dx); blocked.push([o.y - h, o.y + h]); }
      }
      const free = y => blocked.every(([a, b]) => y <= a || y >= b);
      const cands = [0, ...blocked.flat()].sort((a, b) => Math.abs(a) - Math.abs(b));
      d.y = cands.find(free) ?? 0;
      done.push(d);
    }
    const reach = done.reduce((m, d) => Math.max(m, Math.abs(d.y) + d.r), 20);
    const mid = axisH + reach + 12;
    const bottom = mid + reach + 12;           // the swarm's foot: the lines' labels go under it
    for (const d of done) d.y += mid;
    placed = done.sort((a, b) => a.x - b.x || a.y - b.y);

    layers.grid.replaceChildren();
    layers.lines.replaceChildren();
    layers.tails.replaceChildren();
    layers.labels.replaceChildren();

    // The scale along the top, its ticks a hairline down through the swarm.
    const anchor = x => (x - plotL < 24 ? 'start' : plotR - x < 24 ? 'end' : 'middle');
    for (const v of metric.ticks) {
      const x = xOf(v);
      layers.grid.appendChild(svgEl('line', { x1: x, x2: x, y1: axisH - 4, y2: bottom, class: 'bx-tick' }));
      if (narrow && !metric.phone.includes(v)) continue;
      const t = svgEl('text', { x, y: axisH - 12, class: 'bx-axis', 'text-anchor': anchor(x) });
      t.textContent = metric.fmt(v);
      layers.grid.appendChild(t);
    }
    layers.grid.appendChild(svgEl('line', { x1: 0, x2: width, y1: bottom, y2: bottom, class: 'bx-rule' }));
    // The screen's bounds on this measure: the sides they leave out, shaded.
    const shadeOut = (a, b, edge) => {
      if (b > a) layers.grid.appendChild(svgEl('rect', { x: a, y: axisH - 4, width: b - a, height: bottom - axisH + 4, class: 'bx-cut' }));
      if (edge > plotL && edge < plotR) layers.grid.appendChild(svgEl('line', { x1: edge, x2: edge, y1: axisH - 4, y2: bottom, class: 'bx-cut-edge' }));
    };
    const range = opts.range;
    if (range?.lo > 0) { const x = xOf(range.lo); shadeOut(plotL, x, x); }
    if (range?.hi > 0) { const x = xOf(range.hi); shadeOut(x, plotR, x); }
    const ends = [[metric.ends[0], plotL, 'start'], [metric.ends[1], plotR, 'end']];
    for (const [text, x, a] of ends) {
      const t = svgEl('text', { x, y: 12, class: 'bx-end', 'text-anchor': a });
      t.textContent = text;
      layers.grid.appendChild(t);
    }

    // The lines a company is read against, labelled under the swarm: the IHSG
    // (or the price), and the picked sector's median company. Two labels that
    // would touch take a line each.
    const lines = [];
    const ref = metric.ref(opts.index);
    if (ref && ref.v >= metric.lo && ref.v <= metric.hi) lines.push({ x: xOf(ref.v), text: ref.label, cls: 'bx-ref' });
    const med = opts.sector ? metric.med(companies.find(c => c.sector === opts.sector)?.med) : null;
    if (med && med.v >= metric.lo && med.v <= metric.hi) lines.push({ x: xOf(med.v), text: `${opts.sector} median ${med.text}`, cls: 'bx-median' });
    let lastEnd = -Infinity, row = 0;
    for (const l of lines.sort((a, b) => a.x - b.x)) {
      layers.lines.appendChild(svgEl('line', { x1: l.x, x2: l.x, y1: axisH - 6, y2: bottom + 4, class: l.cls }));
      const w = l.text.length * 6.6;
      const left = Math.max(0, Math.min(width - w, l.x - w / 2));
      row = left < lastEnd + 8 ? row + 1 : 0;
      lastEnd = left + w;
      const t = svgEl('text', { x: left + w / 2, y: bottom + 17 + row * 14, class: `bx-line-label ${l.cls}-label`, 'text-anchor': 'middle' });
      t.textContent = l.text;
      layers.lines.appendChild(t);
    }
    let foot = bottom + 17 + Math.max(0, lines.length - 1) * 14;

    // The count past each end of the scale, in the margin kept for it.
    past.forEach((n, i) => {
      if (!n) return;
      const t = svgEl('text', { x: i ? width : 0, y: mid + 4, class: 'bx-past', 'text-anchor': i ? 'end' : 'start' });
      t.textContent = i ? `${n} ›` : `‹ ${n}`;
      t.appendChild(Object.assign(svgEl('title'), { textContent: `${n} ${n === 1 ? 'company' : 'companies'} with ${metric.past[i]}` }));
      layers.lines.appendChild(t);
    });
    // Who has no place on this measure.
    if (missing.size) {
      foot += 22;
      const t = svgEl('text', { x: 0, y: foot, class: 'bx-sub' });
      t.textContent = 'Not on this scale: ' + [...missing].map(([w, n]) => `${n} ${w}`).join(' · ');
      layers.lines.appendChild(t);
    }

    // Trails: where each dot was (`from`), to where it is. Under the dots,
    // faint, and only past a few pixels: a stock that barely moved has none.
    if (metric.from) {
      for (const d of placed) {
        const v0 = metric.from(d.c);
        if (!(v0 > 0)) continue;
        const x0 = xOf(v0);
        if (Math.abs(x0 - d.x) < d.r + 2) continue;
        layers.tails.appendChild(svgEl('line', { x1: x0, x2: d.x, y1: d.y, y2: d.y, class: `bx-tail ${x0 < d.x ? 'up' : 'down'}${d.dim ? ' dim' : ''}` }));
      }
    }

    // Dots: one per company for the page's life, moved rather than redrawn.
    const shown = new Set();
    const slide = !reduceMotion.matches && svg.dataset.drawn === '1';
    for (const d of placed) {
      let n = nodes.get(d.c.ticker);
      if (!n) {
        n = svgEl('circle', { class: 'bx-dot' });
        n.style.cx = `${d.x}px`; n.style.cy = `${d.y}px`; n.style.r = '0px';
        nodes.set(d.c.ticker, n);
        layers.dots.appendChild(n);
      }
      n.classList.toggle('slide', slide);
      n.classList.toggle('member', d.c.weight != null);
      n.classList.toggle('off', d.off);
      n.classList.toggle('dim', d.dim);
      n.classList.toggle('hidden', false);
      n.style.cx = `${d.x}px`; n.style.cy = `${d.y}px`; n.style.r = `${d.r}px`;
      shown.add(d.c.ticker);
    }
    for (const [t, n] of nodes) if (!shown.has(t)) n.classList.add('hidden');

    const height = foot + 8;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.style.height = `${height}px`;
    svg.dataset.drawn = '1';
    labelDots(opts);
    mark();
  }

  // Direct labels, sparingly: the picked company, and the heaviest few (of
  // the picked sector, once there is one). A label that would collide with
  // one already placed, or sit on a dot, tries another side or is skipped.
  function labelDots(opts) {
    layers.labels.replaceChildren();
    const boxes = [];
    const narrow = bounds[1] - bounds[0] < 580;
    const want = placed.filter(d => d.c.weight != null && !d.dim)
      .sort((a, b) => b.c.weight - a.c.weight).slice(0, opts.sector ? 10 : narrow ? 5 : 8);
    const sel = placed.find(d => d.c.ticker === selected);
    const list = sel ? [sel, ...want.filter(d => d !== sel)] : want;
    const hitsLabel = box => boxes.some(b => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
    // Whether a label would sit on another dot bigger than `minR`. A faded
    // dot is background: a label may cover it.
    const hitsDot = (box, d, minR) => placed.some(o => o !== d && !o.dim && o.r > minR && o.x + o.r > box[0] && o.x - o.r < box[2] && o.y + o.r > box[1] && o.y - o.r < box[3]);
    for (const d of list) {
      const w = d.c.ticker.length * 7 + 4;
      // Right of the dot, left, above or below: the first side clear of other
      // labels and dots, else one that covers only small dots (a heavyweight's
      // name is worth more than a glimpse of a minnow). Inside the plot, so a
      // label never covers the count past an end or the scale. The one picked
      // is always labelled.
      const k = d.r * 0.7;   // the diagonals: off the dot's shoulder
      const sides = [[d.x + d.r + 4, d.y - 7], [d.x - d.r - 4 - w, d.y - 7], [d.x - w / 2, d.y - d.r - 15], [d.x - w / 2, d.y + d.r + 1],
        [d.x + k + 2, d.y - k - 14], [d.x - k - 2 - w, d.y - k - 14], [d.x + k + 2, d.y + k], [d.x - k - 2 - w, d.y + k]]
        .filter(([x, y]) => x >= bounds[0] && x + w <= bounds[1] && y >= bounds[2])
        .map(([x, y]) => [x, y, x + w, y + 14]);
      const clear = minR => sides.find(b => !hitsLabel(b) && !hitsDot(b, d, minR));
      const box = clear(0) ?? clear(3.5) ?? clear(6) ?? (want.indexOf(d) < 3 ? clear(9) : null) ?? (d === sel ? sides.find(b => !hitsLabel(b)) ?? sides[0] : null);
      if (!box) continue;
      boxes.push(box);
      const t = svgEl('text', { x: box[0], y: box[1] + 11, class: d === sel ? 'bx-label picked' : 'bx-label' });
      t.textContent = d.c.ticker;
      layers.labels.appendChild(t);
    }
  }

  function mark() {
    for (const [t, n] of nodes) {
      n.classList.toggle('picked', t === selected);
      n.classList.toggle('lift', t === hovered && t !== selected);
    }
  }

  const nearest = e => {
    const box = svg.getBoundingClientRect();
    const px = e.clientX - box.left, py = e.clientY - box.top;
    let best = null, bestD = HIT * HIT;
    for (const d of placed) {
      const dd = (d.x - px) ** 2 + (d.y - py) ** 2 - d.r * d.r;
      if (dd < bestD) { bestD = dd; best = d; }
    }
    return best;
  };

  svg.addEventListener('pointermove', e => {
    const d = nearest(e);
    const t = d?.c.ticker ?? null;
    if (t === hovered) return;
    hovered = t;
    svg.style.cursor = d ? 'pointer' : 'default';
    mark();
    onHover(d?.c ?? null);
  });
  svg.addEventListener('pointerleave', () => { hovered = null; mark(); onHover(null); });
  svg.addEventListener('click', e => { const d = nearest(e); if (d) select(d.c.ticker); });

  // Keyboard: left and right walk the dots in order along the scale; up and
  // down step to the nearest dot above or below.
  svg.addEventListener('keydown', e => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key) || !placed.length) return;
    e.preventDefault();
    const i = placed.findIndex(d => d.c.ticker === selected);
    if (i < 0) return select(placed[0].c.ticker);
    if (e.key === 'ArrowLeft') return i > 0 && select(placed[i - 1].c.ticker);
    if (e.key === 'ArrowRight') return i < placed.length - 1 && select(placed[i + 1].c.ticker);
    const cur = placed[i], up = e.key === 'ArrowUp';
    const next = placed.filter(d => (up ? d.y < cur.y - 1 : d.y > cur.y + 1))
      .reduce((best, d) => {
        const score = (d.x - cur.x) ** 2 * 4 + (d.y - cur.y) ** 2;
        return !best || score < best.score ? { d, score } : best;
      }, null);
    if (next) select(next.d.c.ticker);
  });

  function select(ticker) {
    selected = ticker;
    if (state) labelDots(state);
    mark();
    const c = state?.companies.find(x => x.ticker === ticker) || null;
    onSelect(c);
  }

  // Redrawn when the width changes, never the height: a draw changes the
  // height itself, and answering that would cut a metric switch's glide short.
  let pending = 0, lastWidth = 0;
  new ResizeObserver(entries => {
    const w = Math.round(entries[0].contentRect.width);
    if (w === lastWidth) return;
    lastWidth = w;
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(() => { if (state) { svg.dataset.drawn = '0'; draw(state.companies, state); } });
  }).observe(svg.parentElement);

  return { draw, select, selected: () => selected };
}
