// ══════════════════════════════════════════════════════════════════
// Every company against its sector: one dot per company, in its sector's row,
// placed by how many doublings separate its figure from the sector's median.
// Left of the centre line it costs less than its sector, right of it more.
// A dot's area is its weight in the IHSG. One metric at a time (P/E, P/BV,
// dividend yield, or our estimate of worth against the price); switching
// glides every dot to its new place.
//
// Drawn in real pixels (viewBox = on-screen size, redrawn on resize) so the
// labels stay legible on a phone, like the sector rotation figure. Each
// company keeps one <circle> for the page's life, so a metric switch is a
// transition rather than a redraw. Names come from Yahoo: text only.
// ══════════════════════════════════════════════════════════════════

const SVG_NS = 'http://www.w3.org/2000/svg';
const SPAN = 2;          // log₂ units either side of the centre: ¼× to 4×
const HIT = 24;          // px: the pointer only has to be nearest, within this
const svgEl = (name, attrs = {}) => {
  const n = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
};
const times = (v, dp = 1) => v == null ? '—' : (v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(dp)) + '×';
const pctOf = (v, dp = 1) => v == null ? '—' : (v * 100).toFixed(dp) + '%';

// What each metric places a company by. `x` is log₂ of how much cheaper (<0)
// or dearer (>0) it is than its benchmark; null when it has no place on this
// metric, and `why` says why, for the count beside its sector.
export const METRICS = {
  pe: {
    label: 'P/E', caption: "Its P/E against its sector's median P/E",
    ticks: ['¼×', '½×', 'Sector median', '2×', '4×'],
    x: c => (c.pe > 0 && c.med?.pe ? Math.log2(c.pe / c.med.pe) : null),
    why: c => (c.eps < 0 ? 'losing money' : 'no P/E'),
    median: m => (m?.pe ? `median company ${times(m.pe)}` : 'no median'),
  },
  pb: {
    label: 'P/BV', caption: "Its P/BV against its sector's median P/BV",
    ticks: ['¼×', '½×', 'Sector median', '2×', '4×'],
    x: c => (c.pb > 0 && c.med?.pb ? Math.log2(c.pb / c.med.pb) : null),
    why: c => (c.bvps < 0 ? 'negative book' : 'no P/BV'),
    median: m => (m?.pb ? `median company ${times(m.pb, 2)}` : 'no median'),
  },
  // A higher yield is the cheaper share, so the ratio is turned over: a
  // company paying twice its sector's yield sits one step left.
  dy: {
    label: 'Dividend yield', caption: "Its dividend yield against its sector's median, among those that pay",
    ticks: ['4×', '2×', 'Sector median', '½×', '¼×'],
    x: c => (c.dy > 0 && c.med?.dy ? Math.log2(c.med.dy / c.dy) : null),
    why: c => (c.dy === 0 ? 'paying nothing' : 'no dividend record'),
    median: m => (m?.dy ? `median payer ${pctOf(m.dy)}` : 'no median'),
  },
  // Not against the sector: against the company's own price.
  worth: {
    label: 'Worth', caption: 'Our estimate of its worth against its price',
    ticks: ['4×', '2×', 'At its price', '½×', '¼×'],
    x: c => (c.fairValue > 0 && c.price > 0 ? Math.log2(c.price / c.fairValue) : null),
    why: c => (c.fairValue != null ? 'no value' : 'not estimated'),
    median: () => '',
  },
};

/**
 * mount(svg, { onSelect, onHover }) → { draw(companies, opts), select(ticker), resize() }.
 * companies: [{ ticker, name, sector, weight, med: { pe, pb, dy }, …figures }].
 * opts: { metric, sectors: [names in row order], sector (only that row), query }.
 */
export function mount(svg, { onSelect = () => {}, onHover = () => {} } = {}) {
  const layers = { grid: svgEl('g'), rows: svgEl('g'), dots: svgEl('g', { class: 'bx-dots' }), labels: svgEl('g') };
  svg.append(layers.grid, layers.rows, layers.dots, layers.labels);
  const nodes = new Map();   // ticker → <circle>
  let state = null;          // last draw's inputs
  let placed = [];           // visible dots: { c, x, y, r }
  let rows = [];             // [{ sector, dots: placed sorted by x }]
  let selected = null, hovered = null;
  let bounds = [0, 0];       // the plot's left and right, for the labels

  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

  function draw(companies, opts) {
    state = { companies, ...opts };
    const width = Math.max(280, Math.round(svg.getBoundingClientRect().width));
    const narrow = width < 640;
    const gutter = narrow ? 0 : 172;           // sector names, left
    const edge = 30;                           // each end: the count past the scale
    const plotL = gutter + edge, plotR = width - edge;
    bounds = [plotL, plotR];
    const xOf = v => plotL + (Math.max(-SPAN, Math.min(SPAN, v)) + SPAN) / (2 * SPAN) * (plotR - plotL);
    // One sector alone has the room: its dots are drawn larger.
    const scale = (narrow ? 0.72 : 1) * (opts.sector ? 1.6 : 1);
    const metric = METRICS[opts.metric];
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
    const axisH = 46;
    let top = axisH;

    for (const sector of order) {
      const list = bySector.get(sector) || [];
      const dots = [];
      const missing = new Map();
      const past = [0, 0];   // counted past the left and right ends
      for (const c of list) {
        const v = metric.x(c);
        if (v == null) { const w = metric.why(c); missing.set(w, (missing.get(w) || 0) + 1); continue; }
        const off = Math.abs(v) > SPAN;
        if (off && !keepOff(c)) { past[v < 0 ? 0 : 1]++; continue; }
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
      const textH = narrow ? 0 : 22 + Math.min(2, notes.length) * 13;
      const rowH = Math.max(narrow ? 30 : textH, reach * 2 + 14) + labelH;
      const mid = top + labelH + (rowH - labelH) / 2;

      // Row furniture: a hairline under it, its name and what it leaves out.
      layers.grid.appendChild(svgEl('line', { x1: narrow ? 0 : 0, x2: width, y1: top + rowH, y2: top + rowH, class: 'bx-rule' }));
      const name = svgEl('text', { x: 0, y: narrow ? top + 13 : mid - 8, class: 'bx-sector' });
      name.textContent = sector;
      layers.rows.appendChild(name);
      // Under the name: the median it is measured from, then what has no place.
      (narrow ? notes.slice(0, 1) : notes.slice(0, 2)).forEach((note, i) => {
        const sub = svgEl('text', { x: narrow ? width : 0, y: narrow ? top + 13 : mid + 7 + i * 13, class: 'bx-sub', 'text-anchor': narrow ? 'end' : 'start' });
        sub.textContent = note;
        layers.rows.appendChild(sub);
      });
      // The count past each end of the scale, in the margin kept for it.
      past.forEach((n, i) => {
        if (!n) return;
        const t = svgEl('text', { x: i ? width : plotL - edge + 2, y: mid + 4, class: 'bx-past', 'text-anchor': i ? 'end' : 'start' });
        t.textContent = i ? `${n} ›` : `‹ ${n}`;
        t.appendChild(Object.assign(svgEl('title'), { textContent: `${n} ${n === 1 ? 'company' : 'companies'} past ${i ? 'four times dearer' : 'four times cheaper'} than the median` }));
        layers.rows.appendChild(t);
      });

      for (const d of done) { d.y += mid; placed.push(d); }
      rows.push({ sector, dots: done.slice().sort((a, b) => a.x - b.x) });
      top += rowH;
    }

    // The centre line through every row, and the scale along the top.
    const x0 = xOf(0);
    layers.grid.appendChild(svgEl('line', { x1: x0, x2: x0, y1: axisH - 6, y2: top, class: 'bx-centre' }));
    metric.ticks.forEach((label, i) => {
      const v = i - SPAN, x = xOf(v);
      if (v !== 0) layers.grid.appendChild(svgEl('line', { x1: x, x2: x, y1: axisH - 4, y2: top, class: 'bx-tick' }));
      if (narrow && Math.abs(v) === 1) return;   // a phone keeps the ends and the centre
      const t = svgEl('text', { x, y: axisH - 12, class: v === 0 ? 'bx-axis bx-axis-centre' : 'bx-axis', 'text-anchor': v === -SPAN ? 'start' : v === SPAN ? 'end' : 'middle' });
      t.textContent = label;
      layers.grid.appendChild(t);
    });
    const ends = [['← cheaper', plotL, 'start'], ['dearer →', plotR, 'end']];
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
    for (const d of list) {
      const w = d.c.ticker.length * 7 + 4;
      // Inside the plot, so a label never covers the count past an end.
      const right = d.x + d.r + 4 + w < bounds[1];
      const x = right ? d.x + d.r + 4 : d.x - d.r - 4 - w;
      const box = [x, d.y - 7, x + w, d.y + 7];
      if (d !== sel && boxes.some(b => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
      if (d !== sel && placed.some(o => o !== d && o.x + o.r > box[0] && o.x - o.r < box[2] && o.y + o.r > box[1] && o.y - o.r < box[3] && o.r > 4)) continue;
      boxes.push(box);
      const t = svgEl('text', { x, y: d.y + 4, class: d === sel ? 'bx-label picked' : 'bx-label' });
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
