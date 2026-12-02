// ──────────────────────────────────────────────
// Market Sentiment (LLM-scored, from the day's news headlines)
// ──────────────────────────────────────────────
// Market-wide only — one reading per day, not per ticker (that's what the
// Valuation page is for). The news feed mixes real market items with unrelated
// stories (earthquakes, banking how-tos), so the prompt itself does the
// filtering: score what's relevant, ignore what isn't.
//
// Needs LLM_API_KEY in the Lambda environment — not provisioned by this
// repo. Until it's set, refreshSentiment() in index.js fails cleanly (no key,
// no write) rather than storing a bad reading.

const LLM_URL = 'https://api.deepseek.com/chat/completions'; // OpenAI-compatible
// DeepSeek-V4.1-Flash. `deepseek-chat` was retired on 2026-07-24 (DeepSeek's
// change log); readings stopped after 2026-09-25. Flash rather than V4-Pro: one
// short classification a day needs no reasoning, and Pro costs ~4x as much.
const LLM_MODEL = process.env.SENTIMENT_LLM_MODEL || 'deepseek-flash';

// Which question the score answers, stored on every reading so the page never
// averages across a change of method. 'tape' (until December 2026): the mood of
// the day's headlines, which mostly reported the day's own move — over 77 days
// the score tracked the same-day IHSG return at r = 0.81 (0.98 on live days)
// and the next day's at 0.11, i.e. it repeated the price chart. 'beyond-tape'
// (from December 2026): what the day's news implies for the market from here,
// with the market's own move, flows and stock tips left out.
export const METHOD = 'beyond-tape';

// A full day across the three feeds is ~125 items (~8k tokens, a fraction of a
// cent on deepseek-flash). The old cap of 60 dropped half of a busy day, and
// one story covered 21 times could take a third of what was left — so the cap
// is now only a guard against a runaway feed, and the model groups coverage.
const MAX_HEADLINES = 200;
export const MAX_EVENTS = 5;

export function buildPrompt(headlines) {
  const list = headlines
    .slice(0, MAX_HEADLINES)
    .map((h, i) => `${i + 1}. ${h.title}`)
    .join('\n');

  return `You are a financial market analyst. Below are today's Indonesian news items (headline — the publisher's one-line summary) from three market/finance news feeds. Some are about the Indonesian stock market and economy; others are unrelated (natural disasters, consumer banking tips, promotions) — ignore those.

${list}

STEP 1 — Group the items into EVENTS. Outlets cover one development many times (profiles, reactions, statements, follow-ups); all of those are ONE event. How many items cover an event tells you how much attention it has; it is not a reason to count the event more than once.

STEP 2 — Set aside the TAPE. These items only report what the market itself already did, so they carry no news beyond the price chart:
- index levels and moves (IHSG up/down x%, closes, records), top gainers/losers, most traded, sector moves
- foreign net buy/sell and fund-flow figures, the rupiah's daily move
- stock tips, technical analysis, price targets, "saham pilihan"/"rekomendasi" pieces
Do not let the tape set the score. A day the index rose can still carry bearish news, and the reverse.

STEP 3 — Score what the remaining events IMPLY for the Indonesian stock market from here, from -100 (severely bearish) to +100 (strongly bullish), 0 = nothing material or a balance. Judge consequences, not tone:
- policy, regulation, the central bank, fiscal and political decisions, macro data, commodity and global shocks, governance and legal cases, large corporate actions
- market-wide matters most, then a whole sector, then a single company (only if it is big enough to matter to the index)
- read past the wording: an official leaving under suspicion, a regulator charging market manipulators, or a bad actor being removed can be positive for market integrity even if the headline sounds negative; a "record" that is already priced in can mean little
- where the items state a magnitude (a rupiah amount, a rate change, a number of suspects), let it set how strongly the event pulls the score

If nothing beyond the tape is material, return a score near 0 and say so.

Respond with ONLY a JSON object in exactly this shape:
{"score": <integer -100 to 100>, "label": "<very bearish|bearish|neutral|bullish|very bullish>", "summary": "<one sentence, max 200 characters, on what the news means for the market — not what the index did>", "events": [{"event": "<short name, max 80 characters>", "items": <how many items covered it>, "impact": <integer -100 to 100>, "why": "<max 140 characters>"}]}
List up to ${MAX_EVENTS} events that drove the score, most important first; leave out the tape and unrelated items.`;
}

async function callLLM(prompt) {
  const apiKey = process.env.LLM_API_KEY;
  if (!apiKey) throw new Error('Sentiment scoring is not configured');

  const res = await fetch(LLM_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: LLM_MODEL,
      // The reply now carries up to five events as well as the score.
      max_tokens: 1200,
      // V4 models think by default, and the reasoning would spend the token cap
      // before the answer. Scoring headlines needs none, so it is turned off.
      thinking: { type: 'disabled' },
      // JSON mode: the reply is a JSON object or blank (DeepSeek blanks output
      // it can't parse as JSON) — never prose. A blank reply parses to null,
      // so the day is skipped rather than stored. The prompt names "JSON" and
      // shows the object, as JSON mode requires.
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    // The upstream body (and the exact env var name above) stay in CloudWatch
    // only — index.js's catch-all returns err.message straight to the caller,
    // and /api/sentiment/refresh has no auth, so neither should describe the
    // failure in enough detail to be useful to a stranger probing the endpoint.
    console.error(`LLM HTTP ${res.status}:`, (await res.text()).slice(0, 500));
    throw new Error('Sentiment scoring request failed');
  }

  const json = await res.json();
  return json.choices?.[0]?.message?.content || '';
}

const clampScore = v => Math.max(-100, Math.min(100, Math.round(v)));
const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** Pure parser (exported for tests) — tolerates prose/fences around the JSON.
 * The score is required; `events` is optional and malformed entries are
 * dropped one by one rather than failing the reading. */
export function parseScoreResponse(raw) {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let obj;
  try { obj = JSON.parse(match[0]); } catch { return null; }

  const score = Number(obj.score);
  if (!Number.isFinite(score)) return null;

  const events = (Array.isArray(obj.events) ? obj.events : [])
    .map(e => ({
      event: text(e?.event, 80),
      items: Number.isFinite(Number(e?.items)) ? Math.max(1, Math.round(Number(e.items))) : null,
      impact: Number.isFinite(Number(e?.impact)) ? clampScore(Number(e.impact)) : null,
      why: text(e?.why, 140),
    }))
    .filter(e => e.event && e.impact != null)
    .slice(0, MAX_EVENTS);

  return {
    score: clampScore(score), // clamp — don't trust the model's range
    label: typeof obj.label === 'string' ? obj.label.slice(0, 32) : null,
    summary: typeof obj.summary === 'string' ? obj.summary.slice(0, 300) : '',
    events,
  };
}

/** headlines -> { score, label, summary, events } | null. Throws on a real fetch/auth
 * failure (missing key, network, non-2xx); returns null only when the call
 * succeeded but the model's reply couldn't be parsed — a phantom reading in
 * the time series is worse than a skipped day. */
export async function scoreSentiment(headlines) {
  if (headlines.length === 0) return null;
  const raw = await callLLM(buildPrompt(headlines));
  const parsed = parseScoreResponse(raw);
  if (!parsed) {
    console.error('Sentiment: unparseable LLM response:', raw.slice(0, 300));
    return null;
  }
  return { ...parsed, method: METHOD };
}
