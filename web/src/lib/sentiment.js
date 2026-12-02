// ──────────────────────────────────────────────
// Sentiment — the daily LLM reading of the headlines.
// ──────────────────────────────────────────────
import { BreadthChart } from './breadth-chart.js';
import { getJson, setFreshness, setFreshnessError, ageInDays, longDate } from './shared.js';

const UP = '#2f6b4f', DOWN = '#b0392c';
const ZONE_UP = 'rgba(47,107,79,0.08)', ZONE_DOWN = 'rgba(176,57,44,0.07)';
// The job runs nightly, so anything older than this has stopped, not paused
// for a weekend or a holiday.
const STALE_DAYS = 3;
const SCORE_MA_WINDOW = 7;

const signed = v => v == null ? '—' : (v >= 0 ? '+' : '−') + Math.abs(Math.round(v));

// The score's method changed in December 2026: 'tape' readings scored the mood of
// the headlines (mostly the day's own move); 'beyond-tape' readings score what
// the news implies with the market's own move set aside. The two answer
// different questions, so the average never runs across the change: earlier
// readings stay on the chart as dots only.
const METHOD = 'beyond-tape';

// One read a day is noisy score-to-score, so smooth it with a trailing average
// over readings of the current method.
function attachScoreSmoothing(rows) {
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].method !== METHOD) { rows[i].scoreMA = null; continue; }
    let sum = 0, cnt = 0;
    for (let k = Math.max(0, i - SCORE_MA_WINDOW + 1); k <= i; k++) {
      if (rows[k].method === METHOD && rows[k].score != null) { sum += rows[k].score; cnt++; }
    }
    rows[i].scoreMA = cnt ? parseFloat((sum / cnt).toFixed(2)) : null;
  }
}

// The events behind a reading. Built from DOM nodes, never innerHTML: the text
// is a language model's paraphrase of third-party headlines.
function renderEvents(latest) {
  const list = document.getElementById('sentiment-events');
  const events = latest.method === METHOD ? (latest.events || []) : [];
  list.parentElement.hidden = !events.length;
  list.replaceChildren(...events.map(e => {
    const li = document.createElement('li');
    const impact = document.createElement('span');
    impact.className = 'event-impact mono';
    impact.textContent = signed(e.impact);
    impact.style.color = e.impact > 0 ? UP : e.impact < 0 ? DOWN : '';
    const body = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'event-name';
    name.textContent = e.event;
    const why = document.createElement('div');
    why.className = 'event-why';
    why.textContent = e.why + (e.items > 1 ? ` · ${e.items} stories` : '');
    body.append(name, why);
    li.append(impact, body);
    return li;
  }));
}

function renderLede(rows) {
  const latest = rows[rows.length - 1];
  const age = ageInDays(latest.date);
  const stale = age > STALE_DAYS;
  const up = latest.score >= 0;

  document.getElementById('reading-count').textContent = rows.length;
  document.getElementById('hero-kicker').textContent = stale ? 'Last reading on file' : 'Latest reading';
  document.getElementById('hero-date').textContent = longDate(latest.date, { weekday: 'short' });
  const score = document.getElementById('sentiment-score');
  score.textContent = signed(latest.score);
  score.style.color = up ? UP : DOWN;
  const verdict = document.getElementById('sentiment-verdict');
  verdict.textContent = latest.label ? latest.label[0].toUpperCase() + latest.label.slice(1) : (up ? 'Bullish' : 'Bearish');
  verdict.style.color = up ? UP : DOWN;
  document.getElementById('score-ma').textContent = signed(latest.scoreMA);
  document.getElementById('headline-count').textContent = latest.headlineCount ?? '—';
  document.getElementById('sentiment-summary').textContent = latest.summary || 'No summary filed for this session.';
  renderEvents(latest);

  // A stale mood dressed as today's is the one thing this page must not show.
  const notice = document.getElementById('stale-notice');
  notice.hidden = !stale;
  if (stale) {
    const b = document.createElement('b');
    b.textContent = `Not updated for ${age} days.`;
    notice.replaceChildren(b, ` The latest reading is from ${longDate(latest.date)}; the nightly job has stopped filing since. The figures below are the last ones on record.`);
  }
}

let chart = null;
function renderChart(rows) {
  const canvas = document.getElementById('sentiment-chart');
  if (!chart) {
    chart = new BreadthChart(canvas, document.getElementById('sentiment-tip'), {
      panel: 'series', field: 'scoreMA', rawField: 'score', legend: false,
      label: 'SENTIMENT', tipLabel: `${SCORE_MA_WINDOW}-day avg`,
      ref: 0, yMin: -100, yMax: 100, tipAd: false,
      zones: [
        { from: 0, to: Infinity, fill: ZONE_UP },
        { from: -Infinity, to: 0, fill: ZONE_DOWN },
      ],
    });
  }
  chart.setData(rows);
}

async function fetchData() {
  try {
    const data = await getJson('/api/sentiment');
    if (!data.success || !data.data?.length) { setFreshness(null); return; }
    const rows = data.data.slice().sort((a, b) => a.date.localeCompare(b.date));
    attachScoreSmoothing(rows);
    setFreshness(rows[rows.length - 1].date, { staleAfter: STALE_DAYS, label: 'Read' });
    renderLede(rows);
    renderChart(rows);
  } catch (err) {
    console.error('Fetch error:', err);
    setFreshnessError(err.message);
  }
}

fetchData();
