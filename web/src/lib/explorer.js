// ══════════════════════════════════════════════════════════════════
// Every company against its sector: one dot per company, in its sector's row,
// on one scale shared by every row and read in the measure's own units (P/E in
// ×, yield in %), so a column means the same figure all the way down. Each
// row's median company is a dark tick: left of it a company costs less than
// its sector, right of it more, and the ticks show how the sectors differ.
// A dot's area is its weight in the IHSG. One measure at a time (P/E, P/BV,
// dividend yield, or the price against its DCF value, where the one line is
// the price itself and runs through every row); switching glides every dot to
// its new place. IHSG members by default (opts.all for the whole listing): the
// other ~330 companies are a fog of small dots round the ones that move it.
//
// The first version centred every row on its own median, in "times the
// median": the centre line looked like one number but meant a different one
// in every row, the yield scale ran backwards, and the sector differences
// were hidden. Don't go back to it.
//
// Drawn in real pixels (viewBox = on-screen size, redrawn on resize) so the
// labels stay legible on a phone, like the sector rotation figure. Each
// company keeps one <circle> for the page's life, so a metric switch is a
// transition rather than a redraw. Names come from Yahoo: text only.
// ══════════════════════════════════════════════════════════════════

const SVG_NS = 'http://www.w3.org/2000/svg';
const HIT = 24;          // px: the pointer only has to be nearest, within this
const svgEl = (name, attrs = {}) => {
  const n = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
};
const times = (v, dp = 1) => v == null ? '—' : (v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(dp)) + '×';
const pctOf = (v, dp = 1) => v == null ? '—' : (v * 100).toFixed(dp) + '%';
const multiple = v => v + '×';
const percent = v => +(v * 100).toFixed(2) + '%';

// What places a company on each measure. `v` is its figure, or null when it
// has no place (`why` says why, for the count beside its sector). Drawn on a
// log scale from `lo` to `hi`, a tick a doubling (`phone`: the ticks a phone
// labels); past either end a company is counted, not drawn. `med` is the
// sector median drawn as each row's tick; `line` a value every row shares.
export const METRICS = {
  pe: {
    label: 'P/E', caption: "Price to earnings. The dark tick in each row is its sector's median company.",
    lo: 2.5, hi: 160, ticks: [5, 10, 20, 40, 80], phone: [5, 20, 80], fmt: multiple,
    ends: ['← cheaper', 'dearer →'], past: ['a P/E under 2.5×', 'a P/E over 160×'],
    v: c => (c.pe > 0 ? c.pe : null),
    med: m => m?.pe ?? null,
    why: c => (c.eps < 0 ? 'losing money' : 'no P/E'),
    median: m => (m?.pe ? `median company ${times(m.pe)}` : 'no median'),
  },
  pb: {
    label: 'P/BV', caption: "Price to book value. The dark tick in each row is its sector's median company.",
    lo: 0.125, hi: 16, ticks: [0.25, 0.5, 1, 2, 4, 8], phone: [0.25, 1, 4], fmt: multiple,
    ends: ['← cheaper', 'dearer →'], past: ['a P/BV under 0.125×', 'a P/BV over 16×'],
    v: c => (c.pb > 0 ? c.pb : null),
    med: m => m?.pb ?? null,
    why: c => (c.bvps < 0 ? 'negative book' : 'no P/BV'),
    median: m => (m?.pb ? `median company ${times(m.pb, 2)}` : 'no median'),
  },
  // A higher yield is the cheaper share, but the scale runs the way numbers
  // do: low on the left. The ends say which way pays more.
  dy: {
    label: 'Dividend yield', caption: "Dividends paid over a year, on today's price. The dark tick in each row is its sector's median payer.",
    lo: 0.0025, hi: 0.32, ticks: [0.005, 0.01, 0.02, 0.04, 0.08, 0.16], phone: [0.01, 0.04, 0.16], fmt: percent,
    ends: ['← pays less', 'pays more →'], past: ['a yield under 0.25%', 'a yield over 32%'],
    v: c => (c.dy > 0 ? c.dy : null),
    med: m => m?.dy ?? null,
    why: c => (c.dy === 0 ? 'paying nothing' : 'no dividend record'),
    median: m => (m?.dy ? `median payer ${pctOf(m.dy)}` : 'no median'),
  },
  // Not against the sector: the price against the company's own DCF value,
  // so the one line (the price) is the same in every row. Ticks read like the
  // table's "vs price": +100% is a DCF value twice the price.
  worth: {
    label: 'DCF', caption: 'Its DCF value against its own price. Left of the line, the price is below its DCF value.',
    lo: 0.25, hi: 4, ticks: [0.25, 0.5, 2, 4], phone: [0.25, 4], line: 1,
    fmt: v => ({ 0.25: '+300%', 0.5: '+100%', 1: 'At its price', 2: '−50%', 4: '−75%' })[v],
    ends: ['← cheaper', 'dearer →'], past: ['a DCF value over four times the price', 'a DCF value under a quarter of the price'],
    v: c => (c.fairValue > 0 && c.price > 0 ? c.price / c.fairValue : null),
    med: () => null,
    why: c => (c.fairValue != null ? 'negative DCF' : 'no DCF'),
    median: () => '',
  },
};

/**
 * mount(svg, { onSelect, onHover }) → { draw(companies, opts), select(ticker), resize() }.
 * companies: [{ ticker, name, sector, weight, med: { pe, pb, dy }, …figures }].
 * opts: { metric, sectors: [names in row order], sector (only that row), query,
 *         all (the whole listing, not only IHSG members) }.
 */
export function mount(svg, { onSelect = () => {}, onHover = () => {} } = {}) {
  const layers = { grid: svgEl('g'), rows: svgEl('g'), dots: svgEl('g', { class: 'bx-dots' }), labels: svgEl('g') };
  svg.append(layers.grid, layers.rows, layers.dots, layers.labels);
  const nodes = new Map();   // ticker → <circle>
  let state = null;          // last draw's inputs
  let placed = [];           // visible dots: { c, x, y, r }
  let rows = [];             // [{ sector, dots: placed sorted by x }]
  let selected = null, hovered = null;
  let bounds = [0, 0, 0];    // the plot's left, right and top, for the labels

  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

  function draw(companies, opts) {
    state = { companies, ...opts };
    const width = Math.max(280, Math.round(svg.getBoundingClientRect().width));
    const narrow = width < 640;
    const gutter = narrow ? 0 : 172;           // sector names, left
    const edge = 30;                           // each end: the count past the scale
    const plotL = gutter + edge, plotR = width - edge;
    const axisH = 46;                          // the scale along the top
    bounds = [plotL, plotR, axisH];
    const metric = METRICS[opts.metric];
    // Log scale, clamped: a company past an end that is still drawn (picked,
    // or searched for) sits on the end, hollow.
    const lnLo = Math.log(metric.lo), lnHi = Math.log(metric.hi);
    const xOf = v => plotL + Math.max(0, Math.min(1, (Math.log(v) - lnLo) / (lnHi - lnLo))) * (plotR - plotL);
    // One sector alone has the room: its dots are drawn larger.
    const scale = (narrow ? 0.72 : 1) * (opts.sector ? 1.6 : 1);
    const query = (opts.query || '').trim().toLowerCase();
    const matches = c => !query || c.ticker.toLowerCase().includes(query) || (c.name || '').toLowerCase().includes(query);
    // Past the scale's ends a company is counted, not drawn: drawn, they stack
    // into chains at the edge. The one picked, or searched for, still shows.
    const keepOff = c => c.ticker === selected || (query && matches(c));

    // Rows: the sectors in order, or the one picked.
    const order = opts.sector ? [opts.sector] : opts.sectors;
    const bySector = new Map(order.map(s => [s, []]));
    for (const c of companies) bySector.get(c.sector)?.push(c);

    layers.grid.replaceChildren();
    layers.rows.replaceChildren();
    layers.labels.replaceChildren();
    placed = [];
    rows = [];
    let top = axisH;

    for (const sector of order) {
      const list = bySector.get(sector) || [];
      const dots = [];
      const missing = new Map();
      const past = [0, 0];   // counted past the left and right ends
      for (const c of list) {
        if (!opts.all && c.weight == null && !keepOff(c)) continue;
        const v = metric.v(c);
        if (v == null) { const w = metric.why(c); missing.set(w, (missing.get(w) || 0) + 1); continue; }
        const off = v < metric.lo || v > metric.hi;
        if (off && !keepOff(c)) { past[v < metric.lo ? 0 : 1]++; continue; }
        const r = (c.weight != null ? 3 + Math.sqrt(c.weight) * 2.6 : 2.6) * scale;
        dots.push({ c, v, x: xOf(v), r, off });
      }
      // Beeswarm: biggest first, so the heavyweights sit on the row's spine;
      // each dot takes the nearest height its placed neighbours leave free.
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
      const reach = done.reduce((m, d) => Math.max(m, Math.abs(d.y) + d.r), 8);
      const notes = [metric.median(list[0]?.med), ...[...missing].map(([w, n]) => `${n} ${w}`)].filter(Boolean);
      const labelH = narrow ? 18 : 0;
      // Tall enough for the dots, and on a wide screen for the name and its notes.
      // The name and up to two notes, as one block centred on the row.
      const blockH = 14 + Math.min(2, notes.length) * 13;
      const textH = narrow ? 0 : blockH + 18;
      const rowH = Math.max(narrow ? 30 : textH, reach * 2 + 14) + labelH;
      const mid = top + labelH + (rowH - labelH) / 2;

      // Row furniture: a hairline under it, its median's tick, its name and
      // what it leaves out.
      layers.grid.appendChild(svgEl('line', { x1: 0, x2: width, y1: top + rowH, y2: top + rowH, class: 'bx-rule' }));
      const med = metric.med(list[0]?.med);
      if (med != null && med >= metric.lo && med <= metric.hi) {
        const xm = xOf(med);
        layers.rows.appendChild(svgEl('line', { x1: xm, x2: xm, y1: top + labelH + 3, y2: top + rowH - 3, class: 'bx-median' }));
      }
      const nameY = narrow ? top + 13 : mid - blockH / 2 + 11;
      const name = svgEl('text', { x: 0, y: nameY, class: 'bx-sector' });
      name.textContent = sector;
      layers.rows.appendChild(name);
      // Under the name: the median it is measured from, then what has no place.
      // The median's note carries a small copy of its tick, as its key.
      (narrow ? notes.slice(0, 1) : notes.slice(0, 2)).forEach((note, i) => {
        const keyed = i === 0 && med != null;
        const y = narrow ? top + 13 : nameY + 15 + i * 13;
        const sub = svgEl('text', { x: narrow ? width : keyed ? 7 : 0, y, class: 'bx-sub', 'text-anchor': narrow ? 'end' : 'start' });
        sub.textContent = note;
        layers.rows.appendChild(sub);
        if (keyed) {
          const kx = narrow ? width - sub.getComputedTextLength() - 7 : 0;
          layers.rows.appendChild(svgEl('rect', { x: kx, y: y - 8, width: 2, height: 9, class: 'bx-median-key' }));
        }
      });
      // The count past each end of the scale, in the margin kept for it.
      past.forEach((n, i) => {
        if (!n) return;
        const t = svgEl('text', { x: i ? width : plotL - edge + 2, y: mid + 4, class: 'bx-past', 'text-anchor': i ? 'end' : 'start' });
        t.textContent = i ? `${n} ›` : `‹ ${n}`;
        t.appendChild(Object.assign(svgEl('title'), { textContent: `${n} ${n === 1 ? 'company' : 'companies'} with ${metric.past[i]}` }));
        layers.rows.appendChild(t);
      });

      for (const d of done) { d.y += mid; placed.push(d); }
      rows.push({ sector, dots: done.slice().sort((a, b) => a.x - b.x) });
      top += rowH;
    }

    // The scale along the top, its ticks a hairline down through every row,
    // and the price line (DCF only) in ink.
    const anchor = x => (x - plotL < 24 ? 'start' : plotR - x < 24 ? 'end' : 'middle');
    for (const v of metric.ticks) {
      const x = xOf(v);
      layers.grid.appendChild(svgEl('line', { x1: x, x2: x, y1: axisH - 4, y2: top, class: 'bx-tick' }));
      if (narrow && !metric.phone.includes(v)) continue;
      const t = svgEl('text', { x, y: axisH - 12, class: 'bx-axis', 'text-anchor': anchor(x) });
      t.textContent = metric.fmt(v);
      layers.grid.appendChild(t);
    }
    if (metric.line != null) {
      const x = xOf(metric.line);
      layers.grid.appendChild(svgEl('line', { x1: x, x2: x, y1: axisH - 6, y2: top, class: 'bx-centre' }));
      const t = svgEl('text', { x, y: axisH - 12, class: 'bx-axis bx-axis-centre', 'text-anchor': 'middle' });
      t.textContent = metric.fmt(metric.line);
      layers.grid.appendChild(t);
    }
    const ends = [[metric.ends[0], plotL, 'start'], [metric.ends[1], plotR, 'end']];
    for (const [text, x, anchor] of ends) {
      const t = svgEl('text', { x, y: 12, class: 'bx-end', 'text-anchor': anchor });
      t.textContent = text;
      layers.grid.appendChild(t);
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
      n.classList.toggle('dim', !matches(d.c));
      n.classList.toggle('hidden', false);
      n.style.cx = `${d.x}px`; n.style.cy = `${d.y}px`; n.style.r = `${d.r}px`;
      shown.add(d.c.ticker);
    }
    for (const [t, n] of nodes) if (!shown.has(t)) n.classList.add('hidden');

    svg.setAttribute('viewBox', `0 0 ${width} ${top + 4}`);
    svg.style.height = `${top + 4}px`;
    svg.dataset.drawn = '1';
    labelDots(opts);
    mark();
  }

  // Direct labels, sparingly: the picked company, and the heaviest few
  // (all of a sector's heavyweights once a single sector is shown). A label
  // that would collide with one already placed is skipped.
  function labelDots(opts) {
    layers.labels.replaceChildren();
    const boxes = [];
    const want = placed.filter(d => d.c.weight != null).sort((a, b) => b.c.weight - a.c.weight).slice(0, opts.sector ? 12 : 7);
    const sel = placed.find(d => d.c.ticker === selected);
    const list = sel ? [sel, ...want.filter(d => d !== sel)] : want;
    const hitsLabel = box => boxes.some(b => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
    // Whether a label would sit on another dot bigger than `minR`.
    const hitsDot = (box, d, minR) => placed.some(o => o !== d && o.r > minR && o.x + o.r > box[0] && o.x - o.r < box[2] && o.y + o.r > box[1] && o.y - o.r < box[3]);
    for (const d of list) {
      const w = d.c.ticker.length * 7 + 4;
      // Right of the dot, left, above or below: the first side clear of other
      // labels and dots, else one that covers only small dots (a heavyweight's
      // name is worth more than a glimpse of a minnow). Inside
      // the plot, so a label never covers the count past an end or the scale.
      // The one picked is always labelled.
      const sides = [[d.x + d.r + 4, d.y - 7], [d.x - d.r - 4 - w, d.y - 7], [d.x - w / 2, d.y - d.r - 15], [d.x - w / 2, d.y + d.r + 1]]
        .filter(([x, y]) => x >= bounds[0] && x + w <= bounds[1] && y >= bounds[2])
        .map(([x, y]) => [x, y, x + w, y + 14]);
      const clear = minR => sides.find(b => !hitsLabel(b) && !hitsDot(b, d, minR));
      const box = clear(0) ?? clear(3.5) ?? clear(6) ?? (d === sel ? sides.find(b => !hitsLabel(b)) ?? sides[0] : null);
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

  // Keyboard: arrows walk the dots — left and right along a row, up and down
  // to the nearest dot in the next row.
  svg.addEventListener('keydown', e => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key) || !rows.length) return;
    e.preventDefault();
    let ri = rows.findIndex(r => r.dots.some(d => d.c.ticker === selected));
    if (ri < 0) { const first = rows.find(r => r.dots.length); if (first) select(first.dots[0].c.ticker); return; }
    const row = rows[ri].dots, i = row.findIndex(d => d.c.ticker === selected);
    if (e.key === 'ArrowLeft' && i > 0) return select(row[i - 1].c.ticker);
    if (e.key === 'ArrowRight' && i < row.length - 1) return select(row[i + 1].c.ticker);
    const step = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
    if (!step) return;
    const x = row[i].x;
    for (ri += step; ri >= 0 && ri < rows.length; ri += step) {
      if (!rows[ri].dots.length) continue;
      const next = rows[ri].dots.reduce((a, b) => (Math.abs(b.x - x) < Math.abs(a.x - x) ? b : a));
      return select(next.c.ticker);
    }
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
