// ──────────────────────────────────────────────
// Charts — every time-series chart on the site, drawn by TradingView
// Lightweight Charts™ (canvas, Apache 2.0).
//
//   TradingView Lightweight Charts™
//   Copyright (c) 2026 TradingView, Inc. https://www.tradingview.com/
//
// The licence asks for that notice and a link to tradingview.com on the site:
// the footer carries the link (Base.astro), so the in-chart logo is off.
//
// Three shapes, one look:
//   SeriesChart  a reading over time: the breadth line, the thrust, the
//                oscillators, sentiment, the trend line. Splits green/red at
//                its reference line (a Baseline series), never by its last value.
//   PriceChart   the IHSG's candles, with volume and its 20-session average in a
//                pane beneath (its own scale, so the price axis labels only prices).
//   PaneChart    one stock's candles with readings stacked under them, each on
//                its own scale, on one date axis (one pane each).
//
// Every chart: no scroll or zoom (the page's own controls pick the range, and
// the page must keep scrolling under a finger), a vertical crosshair, and a
// tooltip built from DOM nodes. Every series carries a point for every row
// (whitespace where there is no value), so a crosshair's logical index is the
// row's index on all of them.
// ──────────────────────────────────────────────
import {
  createChart, LineSeries, BaselineSeries, CandlestickSeries, HistogramSeries, AreaSeries, TickMarkType,
  ColorType, CrosshairMode, LineStyle, PriceScaleMode,
} from 'lightweight-charts';
import { UP, DOWN, INK, INK_FAINT, GOLD, SURFACE, RULE, alpha } from './palette.js';
import { compact, fixed, whole, signed, dateText, NONE } from './format.js';

const FONT = "'JetBrains Mono', ui-monospace, monospace";
const UP_FILL = alpha(UP, 0.12), DOWN_FILL = alpha(DOWN, 0.12);
const REF_LINE = alpha(INK, 0.22);
const DOTS = alpha(INK, 0.2);

const isoDate = t => (typeof t === 'string' ? t
  : typeof t === 'object' && t ? `${t.year}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}`
    : new Date(t * 1000).toISOString().slice(0, 10));

// Date axis labels. The library's default writes a day-of-month tick as a
// bare number, so a year read "Mar · 2 · May · 4 · Jul" (2 April, 4 June)
// and looked like a typo; a day tick now names its month.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sept', 'Oct', 'Nov', 'Dec'];
function tickLabel(t, type) {
  const [y, m, d] = isoDate(t).split('-').map(Number);
  if (type === TickMarkType.Year) return String(y);
  if (type === TickMarkType.Month) return MONTHS[m - 1];
  if (type === TickMarkType.DayOfMonth) return `${d} ${MONTHS[m - 1]}`;
  return null;   // intraday: the library's own
}

/** Axis labels: compact past a thousand, else `decimals` places. */
export function axisNumber(v, decimals = 0) {
  return Math.abs(v) >= 1000 ? compact(v) : fixed(v, decimals).replace('-', '−');
}

function chartOptions() {
  return {
    autoSize: true,
    layout: {
      background: { type: ColorType.Solid, color: 'transparent' },
      textColor: INK_FAINT, fontFamily: FONT, fontSize: 11,
      attributionLogo: false,
      panes: { separatorColor: RULE, separatorHoverColor: 'transparent', enableResize: false },
    },
    grid: { vertLines: { visible: false }, horzLines: { color: alpha(INK, 0.07) } },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.06, bottom: 0.06 } },
    timeScale: {
      borderColor: RULE, fixLeftEdge: true, fixRightEdge: true,
      lockVisibleTimeRangeOnResize: true, minBarSpacing: 0.01, rightOffset: 0,
      tickMarkFormatter: tickLabel,
    },
    crosshair: {
      mode: CrosshairMode.Normal,
      vertLine: { color: alpha(INK, 0.35), style: LineStyle.Dashed, width: 1, labelBackgroundColor: INK },
      horzLine: { visible: false, labelVisible: false },
    },
    handleScroll: false,
    handleScale: false,
    localization: { locale: 'en-GB', timeFormatter: t => dateText(isoDate(t)) },
  };
}

// ── Drawing on top of a series: bands, vertical rules, labels ──
// A series primitive whose one view draws in CSS pixels; `paint(scope, self)`
// gets { context, mediaSize } and the primitive, with its chart and series.
class Overlay {
  constructor(paint, zOrder = 'bottom') {
    this.paint = paint;
    this.views = [{ zOrder: () => zOrder, renderer: () => ({ draw: target => target.useMediaCoordinateSpace(scope => this.paint(scope, this)) }) }];
  }
  attached({ chart, series, requestUpdate }) { this.chart = chart; this.series = series; this.requestUpdate = requestUpdate; }
  detached() { this.chart = this.series = this.requestUpdate = null; }
  paneViews() { return this.views; }
  refresh() { this.requestUpdate?.(); }
}

/** Shaded value bands, [{ from, to, fill }]; an open end may be ±Infinity. */
function bands(zones) {
  return new Overlay(({ context, mediaSize }, self) => {
    const y = v => (v === Infinity ? 0 : v === -Infinity ? mediaSize.height : self.series.priceToCoordinate(v));
    for (const z of zones) {
      const top = y(z.to), bottom = y(z.from);
      if (top == null || bottom == null) continue;
      const y0 = Math.max(0, Math.min(top, bottom)), y1 = Math.min(mediaSize.height, Math.max(top, bottom));
      if (y1 <= y0) continue;
      context.fillStyle = z.fill;
      context.fillRect(0, y0, mediaSize.width, y1 - y0);
    }
  });
}

/** Full-height rules at dates; `pennant` adds a marker on the floor (an event). */
function rules({ color, width = 1, pennant = false, zOrder = 'top' }) {
  const overlay = new Overlay(({ context, mediaSize }, self) => {
    for (const date of overlay.dates) {
      const x = self.chart.timeScale().timeToCoordinate(date);
      if (x == null) continue;
      context.strokeStyle = color; context.lineWidth = width;
      context.beginPath(); context.moveTo(Math.round(x) + 0.5, 0); context.lineTo(Math.round(x) + 0.5, mediaSize.height); context.stroke();
      if (pennant) {
        const h = mediaSize.height;
        context.fillStyle = GOLD;
        context.beginPath(); context.moveTo(x, h - 8); context.lineTo(x - 4.5, h); context.lineTo(x + 4.5, h); context.closePath(); context.fill();
      }
    }
  }, zOrder);
  overlay.dates = [];
  overlay.set = dates => { overlay.dates = dates; overlay.refresh(); };
  return overlay;
}

/** A small label in the top-left corner of the series' pane. */
function label(text) {
  return new Overlay(({ context }) => {
    const y = 4;
    context.font = `600 10px ${FONT}`;
    context.fillStyle = INK_FAINT;
    context.textBaseline = 'top';
    context.fillText(text, 4, y);
  }, 'top');
}

// ── The shared base: the chart, its crosshair, the tooltip ──
class Chart {
  constructor(host, tip) {
    this.host = host;
    this.tip = tip || null;
    this.rows = [];
    this.hover = -1;
    this.listeners = new Set(); // (i, date) on a reader's hover; (-1, null) on leaving
    this.picked = null;         // (date, i) when the reader clicks a row
    this.build();
  }

  build() {
    this.chart = createChart(this.host, chartOptions());
    this.chart.subscribeCrosshairMove(p => this.moved(p));
    this.chart.subscribeClick(p => {
      const i = this.indexAt(p);
      if (i >= 0 && this.picked) this.picked(this.rows[i].date, i);
    });
  }

  /** Listen to the reader's hover: fn(i, date), and fn(-1, null) when they leave. */
  onHover(fn) { this.listeners.add(fn); return this; }
  /** fn(date, i) when the reader clicks a row. */
  onPick(fn) { this.picked = fn; return this; }

  indexAt(p) {
    if (!p.point || p.logical == null) return -1;
    const i = Math.round(p.logical);
    return i >= 0 && i < this.rows.length ? i : -1;
  }

  moved(p) {
    const i = this.indexAt(p);
    if (i === this.hover) { if (i >= 0) this.placeTip(p.point.x); return; }
    this.hover = i;
    if (i < 0) this.hideTip();
    else { this.fillTip(this.rows[i], i); this.placeTip(p.point.x); }
    for (const fn of this.listeners) fn(i, i >= 0 ? this.rows[i].date : null);
  }

  /** Mark row i from outside (another chart's hover). Never calls the listeners. */
  showIndex(i) {
    const r = this.rows[i], anchor = this.anchor(r);
    if (!r || !anchor) { this.hideIndex(); return; }
    this.chart.setCrosshairPosition(anchor.value, r.date, anchor.series);
    this.hover = i;
    this.fillTip(r, i);
    this.placeTip(this.chart.timeScale().logicalToCoordinate(i) ?? 0);
  }

  hideIndex() {
    this.chart.clearCrosshairPosition();
    this.hover = -1;
    this.hideTip();
  }

  // Which series a synced crosshair sits on, and at what value. Subclasses say.
  anchor() { return null; }

  // ── Tooltip ──
  fillTip() {}
  tipRows(date, rows) {
    if (!this.tip) return;
    const head = document.createElement('div');
    head.className = 'bc-date';
    head.textContent = date;
    this.tip.replaceChildren(head, ...rows.filter(Boolean).map(([name, value, color]) => {
      const row = document.createElement('div');
      row.className = 'bc-row';
      const s = document.createElement('span'); s.textContent = name;
      const b = document.createElement('b'); b.textContent = value;
      if (color) b.style.color = color;
      row.append(s, b);
      return row;
    }));
  }
  placeTip(x) {
    if (!this.tip) return;
    const tip = this.tip;
    tip.style.display = 'block';
    const w = tip.offsetWidth, width = this.host.clientWidth;
    let left = x + 14;
    if (left + w > width - 4) left = x - w - 14;
    tip.style.left = Math.max(4, left) + 'px';
    tip.style.top = '10px';
  }
  hideTip() { if (this.tip) this.tip.style.display = 'none'; }

  destroy() { this.chart.remove(); }
}

// ── A reading over time ──
// spec: { field, tipLabel, ref, unit, decimals, rawField, overlays: [{ field, color, width, label }],
//         yMin, yMax, zones: [{ from, to, fill }], markField, tipAd, area: false + lineColor, tipColor,
//         trend, tipField, backdrop: { field, label }, levels: [{ value, color, label }] }
//   trend     (with area: false) the line is ink while it rises, red while it falls
//   tipField  the tooltip shows this field instead of `field` (the line can be a
//             drawing of the reading, e.g. weekly readings joined through the days)
//   backdrop  a second series (the IHSG) as a grey area behind, on a log scale on the left
//   levels    labelled dashed lines at fixed values
export class SeriesChart extends Chart {
  constructor(host, tip, spec) {
    super(host, tip);
    this.spec = { unit: '', decimals: null, overlays: [], zones: [], tipAd: true, area: true, ...spec };
    const s = this.spec;
    const fixedRange = s.yMin != null && s.yMax != null;
    const common = {
      priceLineVisible: false, lastValueVisible: false,
      priceFormat: { type: 'custom', minMove: 0.01, formatter: v => axisNumber(v, this.axisDecimals()) + s.unit },
    };
    // The backdrop first, so everything draws over it.
    if (s.backdrop) {
      this.chart.applyOptions({ leftPriceScale: { visible: true, borderVisible: false, mode: PriceScaleMode.Logarithmic, scaleMargins: { top: 0.06, bottom: 0 } } });
      this.backdrop = this.chart.addSeries(AreaSeries, {
        priceScaleId: 'left', priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
        lineColor: alpha(INK_FAINT, 0.45), lineWidth: 1, topColor: alpha(INK_FAINT, 0.3), bottomColor: alpha(INK_FAINT, 0.18),
        priceFormat: { type: 'custom', minMove: 1, formatter: v => axisNumber(v) },
      });
    }
    // Daily values first, so the lines draw over the dots.
    if (s.rawField) {
      this.raw = this.chart.addSeries(LineSeries, {
        ...common, color: DOTS, lineWidth: 1, pointMarkersVisible: true, pointMarkersRadius: 1.5,
        crosshairMarkerRadius: 3, crosshairMarkerBorderColor: alpha(INK, 0.6), crosshairMarkerBackgroundColor: SURFACE,
        // Robust 3rd–97th percentiles, so one extreme session doesn't flatten the rest.
        autoscaleInfoProvider: () => (fixedRange || !this.rawRange ? null : { priceRange: this.rawRange }),
      });
    }
    const mainScale = base => {
      if (fixedRange) return { priceRange: { minValue: s.yMin, maxValue: s.yMax } };
      const r = base();
      if (!r) return r;
      if (s.ref != null) { r.priceRange.minValue = Math.min(r.priceRange.minValue, s.ref); r.priceRange.maxValue = Math.max(r.priceRange.maxValue, s.ref); }
      if (s.yMin != null) r.priceRange.minValue = s.yMin;
      if (s.yMax != null) r.priceRange.maxValue = s.yMax;
      return r;
    };
    this.main = s.area
      ? this.chart.addSeries(BaselineSeries, {
        ...common, baseValue: { type: 'price', price: s.ref ?? 0 }, lineWidth: 2,
        topLineColor: UP, topFillColor1: UP_FILL, topFillColor2: UP_FILL,
        bottomLineColor: DOWN, bottomFillColor1: DOWN_FILL, bottomFillColor2: DOWN_FILL,
        crosshairMarkerRadius: 3.4, autoscaleInfoProvider: mainScale,
      })
      : this.chart.addSeries(LineSeries, {
        ...common, color: s.lineColor || INK, lineWidth: 2, crosshairMarkerRadius: 3.4, autoscaleInfoProvider: mainScale,
      });
    this.overlays = s.overlays.map(o => [o, this.chart.addSeries(LineSeries, {
      ...common, color: o.color, lineWidth: o.width || 1.4, crosshairMarkerRadius: 2.6,
      autoscaleInfoProvider: fixedRange ? () => null : undefined,
    })]);
    if (s.ref != null) {
      this.main.createPriceLine({ price: s.ref, color: REF_LINE, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false });
    }
    for (const lv of s.levels || []) {
      this.main.createPriceLine({ price: lv.value, color: lv.color, lineWidth: 2, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: lv.label });
    }
    if (s.zones.length) this.main.attachPrimitive(bands(s.zones));
    if (s.markField) this.main.attachPrimitive(this.marks = rules({ color: alpha(GOLD, 0.5), pennant: true }));
    this.main.attachPrimitive(this.pin = rules({ color: alpha(GOLD, 0.55), width: 1.5 }));
  }

  axisDecimals() { return this.spec.decimals ?? 0; }
  tipDecimals() { return this.spec.decimals ?? (this.spec.unit === '%' ? 1 : 0); }

  setData(rows) {
    this.rows = (rows || []).filter(Boolean);
    const s = this.spec;
    const points = field => this.rows.map(r => (r[field] == null ? { time: r.date } : { time: r.date, value: r[field] }));
    if (this.raw) {
      const values = this.rows.map(r => r[s.rawField]).filter(v => v != null).sort((a, b) => a - b);
      const q = t => values[Math.min(values.length - 1, Math.max(0, Math.round(t * (values.length - 1))))];
      this.rawRange = values.length ? { minValue: q(0.03), maxValue: q(0.97) } : null;
      // A thread joins the dots on a short range; a long one is a cloud.
      const n = this.rows.length;
      this.raw.applyOptions({ lineVisible: n <= 90, pointMarkersRadius: n > 400 ? 0.9 : 1.5 });
      this.raw.setData(points(s.rawField));
    }
    if (this.backdrop) this.backdrop.setData(points(s.backdrop.field));
    if (s.trend) {
      // Each point carries its colour: the direction of the last change, so a
      // flat stretch keeps the colour it came in with.
      let prev = null, falling = false;
      this.falling = this.rows.map(r => {
        const v = r[s.field];
        if (v != null && prev != null && v !== prev) falling = v < prev;
        if (v != null) prev = v;
        return falling;
      });
      this.main.setData(this.rows.map((r, i) => (r[s.field] == null ? { time: r.date }
        : { time: r.date, value: r[s.field], color: this.falling[i] ? DOWN : (s.lineColor || INK) })));
    } else {
      this.main.setData(points(s.field));
    }
    for (const [o, series] of this.overlays) series.setData(points(o.field));
    this.marks?.set(this.rows.filter(r => r[s.markField]).map(r => r.date));
    this.chart.timeScale().fitContent();
  }

  /** Lines toggled off by key: the main field, an overlay's field, or 'daily'. The scale refits. */
  setHidden(keys) {
    const hidden = keys instanceof Set ? keys : new Set(keys || []);
    this.hidden = hidden;
    this.main.applyOptions({ visible: !hidden.has(this.spec.field) });
    this.raw?.applyOptions({ visible: !hidden.has('daily') });
    for (const [o, series] of this.overlays) series.applyOptions({ visible: !hidden.has(o.field) });
  }

  /** Mark one date with a gold rule (null clears it). */
  setPinned(date) { this.pin.set(date ? [date] : []); }

  anchor(r) {
    if (!r) return null;
    const hidden = this.hidden || new Set();
    if (r[this.spec.field] != null && !hidden.has(this.spec.field)) return { series: this.main, value: r[this.spec.field] };
    for (const [o, series] of this.overlays) if (r[o.field] != null && !hidden.has(o.field)) return { series, value: r[o.field] };
    return { series: this.main, value: this.spec.ref ?? 0 };
  }

  fillTip(r, i) {
    const s = this.spec, hidden = this.hidden || new Set();
    const dp = this.tipDecimals();
    const val = r[s.tipField || s.field];
    const side = s.ref != null ? val >= s.ref : val >= 0;
    // A trend line's value is plain while rising and red while falling.
    const color = s.trend ? (this.falling?.[i] ? DOWN : null) : s.tipColor || (side ? UP : DOWN);
    this.tipRows(r.date, [
      val != null && !hidden.has(s.field) && [s.tipLabel, fixed(val, dp) + s.unit, color],
      s.backdrop && r[s.backdrop.field] != null && [s.backdrop.label, whole(r[s.backdrop.field])],
      ...this.overlays.map(([o]) => r[o.field] != null && !hidden.has(o.field) && [o.label, fixed(r[o.field], dp) + s.unit, o.color]),
      s.rawField && r[s.rawField] != null && !hidden.has('daily') && ['daily', fixed(r[s.rawField], 1) + s.unit],
      s.tipAd && r.advances != null && ['adv / dec', `${r.advances} / ${r.declines}`],
    ]);
  }
}

// ── The IHSG: candles, and volume beneath ──
const VOL_UP = alpha(UP, 0.42), VOL_DOWN = alpha(DOWN, 0.42);

export class PriceChart extends Chart {
  constructor(host, tip) {
    super(host, tip);
    this.candles = this.chart.addSeries(CandlestickSeries, {
      upColor: UP, downColor: DOWN, borderVisible: false,
      wickUpColor: alpha(UP, 0.9), wickDownColor: alpha(DOWN, 0.9),
      priceLineVisible: false, lastValueVisible: false,
      priceFormat: { type: 'custom', minMove: 0.01, formatter: v => axisNumber(v) },
    });
    // Volume in a pane of its own beneath, about a fifth of the height.
    const volume = {
      priceLineVisible: false, lastValueVisible: false,
      priceFormat: { type: 'custom', minMove: 1, formatter: v => compact(v) },
    };
    this.volume = this.chart.addSeries(HistogramSeries, volume, 1);
    this.volumeAvg = this.chart.addSeries(LineSeries, { ...volume, color: alpha(INK, 0.6), lineWidth: 1.2, crosshairMarkerVisible: false }, 1);
    this.volume.priceScale().applyOptions({ scaleMargins: { top: 0.18, bottom: 0 } });
    this.volume.attachPrimitive(label('VOLUME'));
    const [prices, volumes] = this.chart.panes();
    prices.setStretchFactor(0.79);
    volumes.setStretchFactor(0.21);
    this.candles.attachPrimitive(this.pin = rules({ color: alpha(GOLD, 0.55), width: 1.5 }));
  }

  setData(rows) {
    this.rows = (rows || []).filter(Boolean);
    const ohlc = r => r.ihsgOpen != null && r.ihsgHigh != null && r.ihsgLow != null && r.ihsg != null;
    this.candles.setData(this.rows.map(r => (ohlc(r)
      ? { time: r.date, open: r.ihsgOpen, high: r.ihsgHigh, low: r.ihsgLow, close: r.ihsg } : { time: r.date })));
    this.volume.setData(this.rows.map(r => (r.ihsgVolume > 0
      ? { time: r.date, value: r.ihsgVolume, color: r.ihsgOpen == null || r.ihsg >= r.ihsgOpen ? VOL_UP : VOL_DOWN }
      : { time: r.date })));
    this.volumeAvg.setData(this.rows.map(r => (r.ihsgVolumeAvg20 > 0 ? { time: r.date, value: r.ihsgVolumeAvg20 } : { time: r.date })));
    this.chart.timeScale().fitContent();
  }

  setPinned(date) { this.pin.set(date ? [date] : []); }

  anchor(r) { return r?.ihsg != null ? { series: this.candles, value: r.ihsg } : null; }

  fillTip(r) {
    const chg = r.ihsgOpen ? (r.ihsg - r.ihsgOpen) / r.ihsgOpen * 100 : null;
    const ohlc = r.ihsgOpen != null;
    this.tipRows(r.date, [
      ['IHSG', whole(r.ihsg)],
      ohlc && ['O', whole(r.ihsgOpen)], ohlc && ['H', whole(r.ihsgHigh)], ohlc && ['L', whole(r.ihsgLow)], ohlc && ['C', whole(r.ihsg)],
      ohlc && ['chg', signed(chg, 2, '%'), chg != null ? (chg >= 0 ? UP : DOWN) : null],
      r.ihsgVolume > 0 && ['vol', compact(r.ihsgVolume, { digits: 2 })],
      r.ihsgVolume > 0 && r.ihsgVolumeAvg20 > 0 && ['vs 20d avg', (r.ihsgVolume / r.ihsgVolumeAvg20).toFixed(2) + '×'],
    ]);
  }
}

// ── One stock: candles, and readings stacked under them ──
// panes: [{ label, tipLabel, kind: 'candle' | 'line' | 'bars', field, height,
//           color, area0, fmt, tipFmt, signColor }]
//   candle  reads open/high/low/close (a row with no open is drawn as a tick)
//   line    one line in `color`; `area0` fills green above zero, red below
//   bars    one bar per session from zero, green up, red down
export class PaneChart extends Chart {
  constructor(host, tip) {
    super(host, tip);
    this.panes = [];
    this.series = [];
  }

  /** Which panes show, top to bottom; the chart grows or shrinks to fit them. */
  setPanes(panes) {
    this.panes = panes;
    this.chart.remove();
    this.build();
    this.series = panes.map((pane, i) => this.addPane(pane, i));
    const axis = 28;
    this.host.style.height = panes.reduce((h, p) => h + p.height, 0) + axis + 'px';
    // Each pane's share of the height, kept through any resize (a stretch
    // factor is proportional; a pixel height is lost when the chart refits).
    this.chart.panes().forEach((p, i) => p.setStretchFactor(panes[i].height));
    if (this.rows.length) this.setData(this.rows);
  }

  addPane(pane, i) {
    const fmt = pane.fmt || (v => axisNumber(v));
    const common = { priceLineVisible: false, lastValueVisible: false, priceFormat: { type: 'custom', minMove: 0.0001, formatter: fmt } };
    let series;
    if (pane.kind === 'candle') {
      series = this.chart.addSeries(CandlestickSeries, {
        ...common, upColor: UP, downColor: DOWN, borderVisible: false, wickUpColor: alpha(UP, 0.9), wickDownColor: alpha(DOWN, 0.9),
      }, i);
    } else if (pane.kind === 'bars') {
      series = this.chart.addSeries(HistogramSeries, { ...common, base: 0 }, i);
    } else if (pane.area0) {
      series = this.chart.addSeries(BaselineSeries, {
        ...common, baseValue: { type: 'price', price: 0 }, lineWidth: 2,
        topLineColor: UP, topFillColor1: UP_FILL, topFillColor2: UP_FILL,
        bottomLineColor: DOWN, bottomFillColor1: DOWN_FILL, bottomFillColor2: DOWN_FILL,
      }, i);
    } else {
      series = this.chart.addSeries(LineSeries, { ...common, color: pane.color || INK, lineWidth: 2 }, i);
    }
    if (pane.kind !== 'candle') {
      series.createPriceLine({ price: 0, color: alpha(INK, 0.3), lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false });
    }
    series.attachPrimitive(label(pane.label.toUpperCase()));
    return series;
  }

  setData(rows) {
    this.rows = (rows || []).filter(Boolean);
    this.panes.forEach((pane, i) => {
      const series = this.series[i];
      if (pane.kind === 'candle') {
        series.setData(this.rows.map(r => {
          if (r.close == null) return { time: r.date };
          const open = r.open ?? r.close;
          return { time: r.date, open, high: r.high ?? Math.max(open, r.close), low: r.low ?? Math.min(open, r.close), close: r.close };
        }));
      } else if (pane.kind === 'bars') {
        series.setData(this.rows.map(r => (r[pane.field] == null ? { time: r.date }
          : { time: r.date, value: r[pane.field], color: r[pane.field] >= 0 ? UP : DOWN })));
      } else {
        series.setData(this.rows.map(r => (r[pane.field] == null ? { time: r.date } : { time: r.date, value: r[pane.field] })));
      }
    });
    this.chart.timeScale().fitContent();
  }

  fillTip(r, i) {
    const prev = this.rows[i - 1];
    const out = [];
    for (const pane of this.panes) {
      if (pane.kind === 'candle') {
        const p = v => (v == null ? NONE : Number(v).toLocaleString('en-US'));
        if (r.open != null) out.push(['Open', p(r.open)], ['High', p(r.high)], ['Low', p(r.low)]);
        out.push(['Close', p(r.close)]);
        if (prev?.close) {
          const chg = r.close / prev.close - 1;
          out.push(['Day', signed(chg * 100, 2, '%'), chg >= 0 ? UP : DOWN]);
        }
      } else {
        const v = r[pane.field];
        const text = v == null ? NONE : (pane.tipFmt || pane.fmt || (t => axisNumber(t)))(v);
        out.push([pane.tipLabel || pane.label, text, v != null && pane.signColor ? (v >= 0 ? UP : DOWN) : null]);
      }
    }
    this.tipRows(r.date, out);
  }
}

/** Hovering any of these charts marks the same row on all the others. */
export function linkCharts(charts) {
  for (const chart of charts) {
    chart.onHover(i => {
      for (const other of charts) {
        if (other === chart) continue;
        if (i >= 0) other.showIndex(i);
        else other.hideIndex();
      }
    });
  }
}
