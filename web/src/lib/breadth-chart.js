// ──────────────────────────────────────────────
// BreadthChart — dependency-free canvas chart for market breadth.
// ES-module port of frontend/breadth-chart.js. Differences: `legend: false`
// drops the on-canvas legend (the page draws its own, once), `colors`
// overrides the palette, and hover runs on pointer events so touch works.
// panel option: 'price' (IHSG candlesticks, with volume bars beneath when rows
//   carry ihsgVolume) | 'series' (an oscillating breadth line, e.g. % Advancing).
//   For 'series' pass { field, label, ref, unit }.
//   Use two instances for two separate charts. No build step, no plugins.
// ──────────────────────────────────────────────
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

/** A trading volume, compact: 25.31B, 840.20M. */
export function fmtVolume(v) {
  if (v == null || !(v > 0)) return '—';
  if (v >= 1e12) return (v / 1e12).toFixed(2) + 'T';
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  return Math.round(v).toLocaleString('en-US');
}

export class BreadthChart {
  constructor(canvas, tooltip, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.tooltip = tooltip || null;
    this.panel = opts.panel || 'price'; // 'price' | 'series'
    this.field = opts.field || 'pctAdvancing'; // data key for the 'series' panel
    this.rawField = opts.rawField || null; // optional faint underlay (unsmoothed)
    this.label = opts.label || '% ADVANCING';       // on-canvas panel label
    this.tipLabel = opts.tipLabel || this.label;     // short label used in the tooltip
    this.legendLabel = opts.legendLabel || this.tipLabel; // legend swatch label
    this.ref = (opts.ref != null) ? opts.ref : null; // neutral/reference line (e.g. 50)
    this.unit = opts.unit || '';
    // Decimal places for the axis and tooltip; null keeps the defaults (0, or 1
    // for '%'). Small-valued readings (a z-score, a ratio) need 1–2.
    this.decimals = (opts.decimals != null) ? opts.decimals : null;
    // extra moving-average lines: [{ field, color, width, label, legend }]
    this.overlays = opts.overlays || [];
    // Fixed y-domain. Needed when the meaning lives in absolute levels (a
    // stochastic's 20/80 bands) rather than in the data's own spread.
    this.yMin = (opts.yMin != null) ? opts.yMin : null;
    this.yMax = (opts.yMax != null) ? opts.yMax : null;
    // shaded value bands drawn behind the lines: [{ from, to, fill }]
    this.zones = opts.zones || [];
    // boolean row field; truthy rows get a marker on the x-axis
    this.markField = opts.markField || null;
    this.tipAd = opts.tipAd !== false; // show the adv/dec row in the tooltip
    this.legend = opts.legend !== false; // on-canvas legend; off when the page has one
    // `area: false` draws the main series as one plain line in `lineColor`,
    // with no red/green fill — for oscillators whose meaning is in the bands.
    this.area = opts.area !== false;
    this.lineColor = opts.lineColor || null;
    // Tooltip value colour; null colours it green/red by sign. A plain level
    // (a price) is neither, and a dark line colour vanishes on the dark tooltip.
    this.tipColor = opts.tipColor || null;
    this.hidden = new Set(); // line keys (field names, or 'daily') toggled off
    this.data = [];
    this.dpr = Math.max(1, window.devicePixelRatio || 1);
    this.hover = -1;
    this.pinned = -1;   // a chosen row, marked until another is chosen
    this.onPick = null; // (i) => void — a click on the chart picks that row
    this.onHover = null; // (i) => void  — set by the hover-sync bus
    this.onLeave = null; // () => void

    // layout
    this.padR = 60;
    this.padL = 12;
    this.padT = 16;
    this.padB = 26;

    this.col = {
      grid: 'rgba(29,24,19,0.07)',
      axis: '#6f685c', // date labels: same AA-passing grey as --ink-faint
      text: '#5b5147',
      up: '#2f6b4f',
      down: '#b0392c',
      line: '#1d1813',
      lineDown: '#b0392c',
      fill: 'rgba(47,107,79,0.12)',
      fillDown: 'rgba(176,57,44,0.12)',
      cross: 'rgba(29,24,19,0.35)',
      wickUp: 'rgba(47,107,79,0.9)',
      wickDown: 'rgba(176,57,44,0.9)',
      volUp: 'rgba(47,107,79,0.42)',
      volDown: 'rgba(176,57,44,0.42)',
      volAvg: 'rgba(29,24,19,0.6)',
      bg: '#fbf8f2',
      ...(opts.colors || {}),
    };

    this._onMove = this._onMove.bind(this);
    this._onLeave = this._onLeave.bind(this);
    this._resize = this._resize.bind(this);

    canvas.addEventListener('pointermove', this._onMove);
    canvas.addEventListener('pointerdown', this._onMove);
    canvas.addEventListener('pointerleave', this._onLeave);
    canvas.addEventListener('click', () => { if (this.onPick && this.hover >= 0) this.onPick(this.hover); });
    this._ro = new ResizeObserver(this._resize);
    this._ro.observe(canvas);
  }

  setData(rows) {
    this.data = (rows || []).filter(r => r != null);
    this._resize();
  }

  destroy() {
    this._ro.disconnect();
    this.canvas.removeEventListener('pointermove', this._onMove);
    this.canvas.removeEventListener('pointerdown', this._onMove);
    this.canvas.removeEventListener('pointerleave', this._onLeave);
  }

  _resize() {
    const c = this.canvas, dpr = this.dpr;
    const w = c.clientWidth, h = c.clientHeight || 320;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    this.w = w; this.h = h;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._draw();
  }

  _plot() {
    const plotW = this.w - this.padL - this.padR;
    const plotH = this.h - this.padT - this.padB;
    return { x: this.padL, y: this.padT, w: plotW, h: plotH };
  }

  _xAt(i, n, p) { return p.x + (i + 0.5) * (p.w / n); }

  _scale(domainMin, domainMax, pxH) {
    const pad = (domainMax - domainMin) * 0.06 || 1;
    const lo = domainMin - pad, hi = domainMax + pad;
    return { lo, hi, y: (v) => pxH * (hi - v) / (hi - lo) };
  }

  _niceTicks(min, max, count) {
    const span = max - min || 1;
    const step0 = span / count;
    const mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const norm = step0 / mag;
    const step = (norm >= 5 ? 5 : norm >= 2 ? 2 : 1) * mag;
    const start = Math.ceil(min / step) * step;
    const ticks = [];
    for (let v = start; v <= max + 1e-9; v += step) ticks.push(v);
    return ticks;
  }

  _fmt(v) {
    const a = Math.abs(v);
    // Rupiah flows run to trillions; the old 'k' alone would print 1500000.0k.
    if (a >= 1e12) return (v / 1e12).toFixed(1) + 'T';
    if (a >= 1e9) return (v / 1e9).toFixed(1) + 'B';
    if (a >= 1e6) return (v / 1e6).toFixed(1) + 'M';
    if (a >= 1000) return (v / 1000).toFixed(1) + 'k';
    return Number(v).toFixed(this.decimals ?? 0);
  }

  _draw() {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.w, this.h);
    const rows = this.data;
    const p = this._plot();
    if (rows.length === 0) {
      ctx.fillStyle = this.col.text;
      ctx.font = '13px JetBrains Mono, monospace';
      ctx.fillText('No data', this.padL + 8, this.h / 2);
      return;
    }
    if (this.panel === 'price') this._drawPrice(rows, p);
    else this._drawSeries(rows, p);
    if (this.pinned >= 0 && this.pinned < rows.length) this._drawPin(rows.length, p);
    if (this.hover >= 0 && this.hover < rows.length) this._drawCrosshair(rows, p);
  }

  _drawGrid(p) {
    const ctx = this.ctx;
    ctx.strokeStyle = this.col.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let g = 0; g <= 4; g++) {
      const y = Math.round(p.y + (p.h * g) / 4) + 0.5;
      ctx.moveTo(p.x, y); ctx.lineTo(p.x + p.w, y);
    }
    ctx.stroke();
  }

  // Shaded value bands (e.g. a stochastic's oversold / overbought zones).
  // Clamped to the plot, so an open-ended band can pass Infinity.
  _drawZones(p, scale) {
    const ctx = this.ctx;
    const clamp = (v) => Math.max(0, Math.min(p.h, scale.y(v)));
    for (const z of this.zones) {
      const yTop = clamp(z.to), yBot = clamp(z.from);
      if (yBot - yTop <= 0) continue;
      ctx.fillStyle = z.fill;
      ctx.fillRect(p.x, p.y + yTop, p.w, yBot - yTop);
    }
  }

  // Event markers: a gold pennant on the axis plus a full-height rule, for
  // rows where markField is truthy (e.g. a breadth-thrust trigger).
  _drawMarks(rows, p, n) {
    if (!this.markField) return;
    const ctx = this.ctx;
    for (let i = 0; i < n; i++) {
      if (!rows[i][this.markField]) continue;
      const x = this._xAt(i, n, p);
      ctx.strokeStyle = 'rgba(166,122,38,0.5)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, p.y); ctx.lineTo(x, p.y + p.h); ctx.stroke();
      ctx.fillStyle = '#a67a26';
      ctx.beginPath();
      ctx.moveTo(x, p.y + p.h - 8); ctx.lineTo(x - 4.5, p.y + p.h); ctx.lineTo(x + 4.5, p.y + p.h);
      ctx.closePath(); ctx.fill();
    }
  }

  _drawXAxis(p, n) {
    const ctx = this.ctx;
    ctx.fillStyle = this.col.text;
    ctx.font = '11px JetBrains Mono, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    // ~90px per label, so narrow (phone) canvases thin the ticks out instead
    // of overprinting them.
    const want = Math.max(2, Math.min(8, n, Math.floor(p.w / 90)));
    // Over a multi-year window, MM-DD alone is ambiguous — show YYYY-MM instead.
    const multiYear = n > 1 && this.data[0].date.slice(0, 4) !== this.data[n - 1].date.slice(0, 4);
    for (let k = 0; k < want; k++) {
      const i = Math.floor((k + 0.5) * n / want);
      const ds = this.data[i].date;
      ctx.fillText(multiYear ? ds.slice(0, 7) : ds.slice(5), this._xAt(i, n, p), p.y + p.h + 6);
    }
  }

  _drawPrice(rows, p) {
    const ctx = this.ctx;
    const n = rows.length;
    // Volume, where the rows carry it, takes the bottom of the plot under the
    // candles; with none (history not filled yet) the candles keep it all.
    const volMax = rows.reduce((m, r) => (r.ihsgVolume > m ? r.ihsgVolume : m), 0);
    const pc = volMax > 0 ? { ...p, h: Math.round(p.h * 0.76) } : p;
    const hiArr = rows.map(r => r.ihsgHigh ?? r.ihsg ?? null).filter(v => v != null);
    const loArr = rows.map(r => r.ihsgLow ?? r.ihsg ?? null).filter(v => v != null);
    const hasOHLC = rows.some(r => r.ihsgOpen != null && r.ihsgHigh != null);
    const scale = (hasOHLC && hiArr.length) ? this._scale(Math.min(...loArr), Math.max(...hiArr), pc.h) : null;

    this._drawGrid(pc);
    if (volMax > 0) this._drawVolume(rows, volMax, p, pc);
    if (scale) {
      const cw = Math.max(1, (p.w / n) * 0.7);
      for (let i = 0; i < n; i++) {
        const r = rows[i];
        if (r.ihsgOpen == null || r.ihsgHigh == null || r.ihsgLow == null || r.ihsg == null) continue;
        const x = this._xAt(i, n, p);
        const up = r.ihsg >= r.ihsgOpen;
        const yO = p.y + scale.y(r.ihsgOpen), yC = p.y + scale.y(r.ihsg);
        ctx.strokeStyle = up ? this.col.wickUp : this.col.wickDown; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(x, p.y + scale.y(r.ihsgHigh)); ctx.lineTo(x, p.y + scale.y(r.ihsgLow)); ctx.stroke();
        ctx.fillStyle = up ? this.col.up : this.col.down;
        ctx.fillRect(x - cw / 2, Math.min(yO, yC), cw, Math.max(1, Math.abs(yC - yO)));
      }
    }
    // y-axis labels (right)
    if (scale) {
      ctx.fillStyle = this.col.text; ctx.font = '11px JetBrains Mono, monospace';
      ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
      for (const t of this._niceTicks(scale.lo, scale.hi, 5)) {
        const y = p.y + scale.y(t);
        if (y < pc.y || y > pc.y + pc.h) continue;
        ctx.fillText(this._fmt(t), p.x + p.w + 6, y);
      }
    }
    this._drawXAxis(p, n);
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    if (this.legend) {
      ctx.fillStyle = this.col.axis; ctx.font = '600 10px JetBrains Mono, monospace';
      ctx.fillText('IHSG', p.x + 4, p.y + 2);
    }
  }

  // Volume bars from the plot's floor, coloured like their candles, scaled to
  // the busiest session shown; the 20-session average (ihsgVolumeAvg20, which
  // the page computes over its full history) is the line through them.
  _drawVolume(rows, volMax, p, pc) {
    const ctx = this.ctx;
    const n = rows.length;
    const top = pc.y + pc.h + Math.round(p.h * 0.05);
    const bot = p.y + p.h;
    const y = v => bot - (bot - top) * (v / volMax);
    const cw = Math.max(1, (p.w / n) * 0.7);
    for (let i = 0; i < n; i++) {
      const r = rows[i];
      if (!(r.ihsgVolume > 0)) continue;
      const up = r.ihsgOpen == null || r.ihsg >= r.ihsgOpen;
      ctx.fillStyle = up ? this.col.volUp : this.col.volDown;
      const yt = y(r.ihsgVolume);
      ctx.fillRect(this._xAt(i, n, p) - cw / 2, yt, cw, Math.max(1, bot - yt));
    }
    ctx.strokeStyle = this.col.volAvg; ctx.lineWidth = 1.2;
    ctx.beginPath();
    let pen = false;
    for (let i = 0; i < n; i++) {
      const a = rows[i].ihsgVolumeAvg20;
      if (!(a > 0)) { pen = false; continue; }
      const x = this._xAt(i, n, p);
      if (pen) ctx.lineTo(x, y(a)); else ctx.moveTo(x, y(a));
      pen = true;
    }
    ctx.stroke();
    ctx.fillStyle = this.col.text; ctx.font = '11px JetBrains Mono, monospace';
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText(this._fmt(volMax), p.x + p.w + 6, top);
    ctx.fillStyle = this.col.axis; ctx.font = '600 10px JetBrains Mono, monospace';
    ctx.fillText('VOLUME', p.x + 4, top);
  }

  _drawSeries(rows, p) {
    const ctx = this.ctx;
    const n = rows.length;
    const field = this.field, ref = this.ref, hidden = this.hidden;
    const mainVis = !hidden.has(field);
    const dailyVis = !!this.rawField && !hidden.has('daily');
    const visOverlays = this.overlays.filter(o => !hidden.has(o.field));

    // Domain from the VISIBLE lines only, so toggling a line off zooms in.
    let dMin = Infinity, dMax = -Infinity;
    const inc = (v) => { if (v == null) return; if (v < dMin) dMin = v; if (v > dMax) dMax = v; };
    if (mainVis) for (let i = 0; i < n; i++) inc(rows[i][field]);
    for (const ov of visOverlays) for (let i = 0; i < n; i++) inc(rows[i][ov.field]);
    if (dailyVis) {
      // Robust 3rd–97th percentiles so one extreme session doesn't flatten it.
      const raws = rows.map(r => r[this.rawField]).filter(v => v != null).sort((a, b) => a - b);
      if (raws.length) {
        const q = (t) => raws[Math.min(raws.length - 1, Math.max(0, Math.round(t * (raws.length - 1))))];
        inc(q(0.03)); inc(q(0.97));
      }
    }
    if (ref != null) inc(ref);

    this._drawGrid(p);
    if (dMin === Infinity) { this._drawXAxis(p, n); return; } // everything toggled off
    if (this.yMin != null) dMin = this.yMin;
    if (this.yMax != null) dMax = this.yMax;
    if (dMin === dMax) { dMin -= 1; dMax += 1; }

    const scale = this._scale(dMin, dMax, p.h);
    this._drawZones(p, scale);
    this._sy = (v) => p.y + scale.y(v); // value→pixel, reused by the crosshair markers
    const lastVal = rows[rows.length - 1][field];
    const above = ref != null ? lastVal >= ref : lastVal >= 0;
    const stroke = above ? this.col.up : this.col.down;
    const fill = above ? this.col.fill : this.col.fillDown;

    // main line + area (anchored to the reference line, else the axis floor)
    if (mainVis) {
      const pts = [];
      for (let i = 0; i < n; i++) {
        if (rows[i][field] == null) continue;
        pts.push([this._xAt(i, n, p), p.y + scale.y(rows[i][field])]);
      }
      if (pts.length) {
        const baseY = p.y + (ref != null ? scale.y(ref) : p.h);
        const area = new Path2D(), line = new Path2D();
        area.moveTo(pts[0][0], baseY);
        line.moveTo(pts[0][0], pts[0][1]);
        for (const [x, y] of pts) { area.lineTo(x, y); line.lineTo(x, y); }
        area.lineTo(pts[pts.length - 1][0], baseY); area.closePath();
        // Paint above and below the reference separately: a series that
        // crosses its neutral line must not read as one colour throughout.
        const half = (top, h, fillCol, strokeCol) => {
          if (h <= 0) return;
          ctx.save();
          ctx.beginPath(); ctx.rect(p.x, top, p.w, h); ctx.clip();
          ctx.fillStyle = fillCol; ctx.fill(area);
          ctx.strokeStyle = strokeCol; ctx.lineWidth = 1.8; ctx.stroke(line);
          ctx.restore();
        };
        if (!this.area) {
          ctx.strokeStyle = this.lineColor || this.col.line; ctx.lineWidth = 1.8; ctx.stroke(line);
        } else if (ref == null) {
          half(p.y, p.h, fill, stroke); // no neutral line to split on
        } else {
          half(p.y, baseY - p.y, this.col.fill, this.col.up);
          half(baseY, p.y + p.h - baseY, this.col.fillDown, this.col.down);
        }
      }
    }
    // Faint unsmoothed "daily" values: a dot per session (a volatility cloud on
    // long ranges) plus a connecting thread on shorter ones. Clipped to plot.
    if (dailyVis) {
      ctx.save();
      ctx.beginPath(); ctx.rect(p.x, p.y, p.w, p.h); ctx.clip();
      if (n <= 90) {
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < n; i++) {
          const rv = rows[i][this.rawField];
          if (rv == null) { started = false; continue; }
          const rx = this._xAt(i, n, p), ry = p.y + scale.y(rv);
          if (!started) { ctx.moveTo(rx, ry); started = true; } else ctx.lineTo(rx, ry);
        }
        ctx.strokeStyle = 'rgba(29,24,19,0.16)'; ctx.lineWidth = 1; ctx.stroke();
      }
      const rad = n > 400 ? 0.9 : 1.5;
      ctx.fillStyle = 'rgba(29,24,19,0.20)';
      for (let i = 0; i < n; i++) {
        const rv = rows[i][this.rawField];
        if (rv == null) continue;
        ctx.beginPath(); ctx.arc(this._xAt(i, n, p), p.y + scale.y(rv), rad, 0, Math.PI * 2); ctx.fill();
      }
      ctx.restore();
    }
    // overlay moving-average lines (e.g. 100-day, 200-day)
    for (const ov of visOverlays) {
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < n; i++) {
        const v = rows[i][ov.field];
        if (v == null) { started = false; continue; }
        const ox = this._xAt(i, n, p), oy = p.y + scale.y(v);
        if (!started) { ctx.moveTo(ox, oy); started = true; } else ctx.lineTo(ox, oy);
      }
      ctx.strokeStyle = ov.color; ctx.lineWidth = ov.width || 1.4; ctx.stroke();
    }
    // reference / neutral line
    const refVal = ref != null ? ref : ((scale.lo < 0 && scale.hi > 0) ? 0 : null);
    if (refVal != null) {
      const zy = p.y + scale.y(refVal);
      ctx.strokeStyle = 'rgba(29,24,19,0.22)'; ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(p.x, zy); ctx.lineTo(p.x + p.w, zy); ctx.stroke(); ctx.setLineDash([]);
    }
    // y-axis labels
    ctx.fillStyle = this.col.text; ctx.font = '11px JetBrains Mono, monospace';
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    for (const t of this._niceTicks(scale.lo, scale.hi, 5)) {
      const y = p.y + scale.y(t);
      if (y < p.y || y > p.y + p.h) continue;
      ctx.fillText(this._fmt(t) + this.unit, p.x + p.w + 6, y);
    }
    this._drawMarks(rows, p, n);
    this._drawXAxis(p, n);
    if (this.legend) this._drawSeriesLegend(p, stroke, mainVis, visOverlays);
  }

  // Compact legend (colored swatch + short label) for the visible lines only.
  _drawSeriesLegend(p, mainColor, mainVis, visOverlays) {
    const ctx = this.ctx;
    const items = [];
    if (mainVis) items.push({ color: mainColor, label: this.legendLabel });
    for (const o of visOverlays) items.push({ color: o.color, label: o.legend || o.label });
    if (!items.length) return;
    ctx.font = '600 10px JetBrains Mono, monospace';
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    let lx = p.x + 4; const ly = p.y + 8;
    for (const it of items) {
      ctx.strokeStyle = it.color; ctx.lineWidth = 2.4;
      ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(lx + 13, ly); ctx.stroke();
      lx += 17;
      ctx.fillStyle = this.col.text;
      ctx.fillText(it.label, lx, ly);
      lx += ctx.measureText(it.label).width + 12;
    }
  }

  // The chosen session: a solid gold rule, quieter than the hover crosshair.
  _drawPin(n, p) {
    const ctx = this.ctx;
    const x = Math.round(this._xAt(this.pinned, n, p)) + 0.5;
    ctx.strokeStyle = 'rgba(166,122,38,0.55)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(x, p.y); ctx.lineTo(x, p.y + p.h); ctx.stroke();
  }

  /** Mark row i as the chosen one (-1 clears it). */
  setPinned(i) {
    this.pinned = i == null ? -1 : i;
    this._draw();
  }

  _drawCrosshair(rows, p) {
    const ctx = this.ctx;
    const i = this.hover;
    const r = rows[i];
    const x = this._xAt(i, rows.length, p);
    ctx.strokeStyle = this.col.cross; ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, p.y); ctx.lineTo(x, p.y + p.h); ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath(); ctx.arc(x, p.y + p.h, 2, 0, Math.PI * 2); ctx.fillStyle = this.col.cross; ctx.fill();
    // Series panels: mark the average (solid dot) and the daily value (hollow
    // ring) at the hovered date, so both tooltip figures are locatable.
    if (this.panel !== 'price' && this._sy) {
      const sv = r[this.field];
      if (sv != null && !this.hidden.has(this.field)) {
        const above = this.ref != null ? (rows[rows.length - 1][this.field] >= this.ref) : (sv >= 0);
        ctx.beginPath(); ctx.arc(x, this._sy(sv), 3.4, 0, Math.PI * 2);
        ctx.fillStyle = above ? this.col.up : this.col.down; ctx.fill();
      }
      for (const ov of this.overlays) {
        if (r[ov.field] == null || this.hidden.has(ov.field)) continue;
        ctx.beginPath(); ctx.arc(x, this._sy(r[ov.field]), 2.6, 0, Math.PI * 2);
        ctx.fillStyle = ov.color; ctx.fill();
      }
      if (this.rawField && r[this.rawField] != null && !this.hidden.has('daily')) {
        ctx.beginPath(); ctx.arc(x, this._sy(r[this.rawField]), 3, 0, Math.PI * 2);
        ctx.fillStyle = this.col.bg; ctx.fill();
        ctx.strokeStyle = 'rgba(29,24,19,0.6)'; ctx.lineWidth = 1.3; ctx.stroke();
      }
    }
    this._updateTooltip(r, x);
  }

  _updateTooltip(r, x) {
    if (!this.tooltip) return;
    const tip = this.tooltip;
    tip.replaceChildren();
    const fmt = (v, d = 2) => v == null ? '—' : Number(v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
    tip.appendChild(el('div', 'bc-date', r.date));

    if (this.panel === 'price') {
      const priceRow = el('div', 'bc-row');
      priceRow.appendChild(el('span', null, 'IHSG'));
      priceRow.appendChild(el('b', null, fmt(r.ihsg, 0)));
      tip.appendChild(priceRow);
      if (r.ihsgOpen != null) {
        for (const pair of [['O', r.ihsgOpen], ['H', r.ihsgHigh], ['L', r.ihsgLow], ['C', r.ihsg]]) {
          const row = el('div', 'bc-row');
          row.appendChild(el('span', null, pair[0]));
          row.appendChild(el('b', null, fmt(pair[1], 0)));
          tip.appendChild(row);
        }
        const chg = r.ihsgOpen ? ((r.ihsg - r.ihsgOpen) / r.ihsgOpen * 100) : null;
        const chgRow = el('div', 'bc-row');
        chgRow.appendChild(el('span', null, 'chg'));
        const cb = el('b', null, (chg >= 0 ? '+' : '') + (chg != null ? chg.toFixed(2) : '—') + '%');
        if (chg != null) cb.style.color = chg >= 0 ? this.col.up : this.col.down;
        chgRow.appendChild(cb);
        tip.appendChild(chgRow);
      }
      if (r.ihsgVolume > 0) {
        const vrow = el('div', 'bc-row');
        vrow.appendChild(el('span', null, 'vol'));
        vrow.appendChild(el('b', null, fmtVolume(r.ihsgVolume)));
        tip.appendChild(vrow);
        if (r.ihsgVolumeAvg20 > 0) {
          const arow = el('div', 'bc-row');
          arow.appendChild(el('span', null, 'vs 20d avg'));
          arow.appendChild(el('b', null, (r.ihsgVolume / r.ihsgVolumeAvg20).toFixed(2) + '×'));
          tip.appendChild(arow);
        }
      }
    } else {
      const val = r[this.field];
      const above = this.ref != null ? (val >= this.ref) : (val >= 0);
      if (val != null && !this.hidden.has(this.field)) {
        const row = el('div', 'bc-row');
        row.appendChild(el('span', null, this.tipLabel));
        const b = el('b', null, fmt(val, this.decimals ?? (this.unit === '%' ? 1 : 0)) + this.unit);
        b.style.color = this.tipColor || (above ? this.col.up : this.col.down);
        row.appendChild(b);
        tip.appendChild(row);
      }
      for (const ov of this.overlays) {
        if (r[ov.field] == null || this.hidden.has(ov.field)) continue;
        const orow = el('div', 'bc-row');
        orow.appendChild(el('span', null, ov.label));
        const ob = el('b', null, fmt(r[ov.field], this.decimals ?? (this.unit === '%' ? 1 : 0)) + this.unit);
        ob.style.color = ov.color;
        orow.appendChild(ob);
        tip.appendChild(orow);
      }
      if (this.rawField && r[this.rawField] != null && !this.hidden.has('daily')) {
        const rw = el('div', 'bc-row');
        rw.appendChild(el('span', null, 'daily'));
        rw.appendChild(el('b', null, fmt(r[this.rawField], 1) + this.unit));
        tip.appendChild(rw);
      }
      if (this.tipAd && r.advances != null) {
        const ad = el('div', 'bc-row');
        ad.appendChild(el('span', null, 'adv / dec'));
        ad.appendChild(el('b', null, r.advances + ' / ' + r.declines));
        tip.appendChild(ad);
      }
    }

    tip.style.display = 'block';
    const tw = tip.offsetWidth;
    let left = x + 14;
    if (left + tw > this.w - 4) left = x - tw - 14;
    tip.style.left = Math.max(4, left) + 'px';
    tip.style.top = '10px';
  }

  _onMove(e) {
    const rect = this.canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const p = this._plot();
    const n = this.data.length;
    if (n === 0) return;
    const i = Math.round((px - p.x) / (p.w / n) - 0.5);
    this.hover = Math.max(0, Math.min(n - 1, i));
    this._draw();
    if (this.onHover) this.onHover(this.hover);
  }

  _onLeave() {
    this.hover = -1;
    if (this.tooltip) this.tooltip.style.display = 'none';
    this._draw();
    if (this.onLeave) this.onLeave();
  }

  // Externally-driven hover (from the cross-chart sync). Does NOT re-broadcast.
  setHover(i) {
    const n = this.data.length;
    if (i == null || i < 0 || n === 0) { this.clearHover(); return; }
    this.hover = Math.max(0, Math.min(n - 1, i));
    this._draw();
  }

  clearHover() {
    this.hover = -1;
    if (this.tooltip) this.tooltip.style.display = 'none';
    this._draw();
  }

  // Toggle which lines are drawn (keys: main field name, overlay field names,
  // or 'daily'). The y-scale re-fits to whatever remains visible.
  setHidden(keys) {
    this.hidden = keys instanceof Set ? keys : new Set(keys || []);
    this._draw();
  }
}

