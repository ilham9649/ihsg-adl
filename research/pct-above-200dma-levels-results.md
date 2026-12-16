# % of IDX stocks above their 200-day MA — where the zone lines go

Run 2026-12-16. `node research/pct-above-200dma.mjs out.json` (same fetch and fold as the breadth refresh, ~967 tickers, history to 2010), then `node research/pct-above-200dma-levels.mjs out.json`.

**Rules, fixed before the run:** weekly readings (last session of each ISO week); IHSG drawdown episodes open past −10% from the running peak and close when the old peak is regained. Correction line = median of each ≥10% episode's lowest breadth reading; Accumulation line = the same over ≥20% episodes. Forward returns are a check, not an input.

**Result: Correction 24%, Accumulation 20%** (medians 24.1 and 19.7). Not the Nasdaq's 25/15.

```
weeks 820, 2011-01-28 → 2026-12-16; stocks counted 335 → 788
latest { date: '2026-12-16', b: 15.36, px: 5081.19580078125, n: 788 }
percentiles p1 14.8  p5 23.0  p10 27.7  p15 29.8  p20 32.2  p25 34.3  p50 45.8  p75 55.1  p90 63.0

≥10% drawdown episodes:
  peak 2011-07-29  trough 2011-10-07  -17.1%  breadth low 37.8 (2011-10-07)  at trough 37.8  end 2012-04-05
  peak 2013-05-24  trough 2013-09-06  -21.0%  breadth low 24.2 (2014-01-10)  at trough 28.1  end 2014-08-22
  peak 2015-03-06  trough 2015-10-02  -23.7%  breadth low 24.0 (2015-08-21)  at trough 24.3  end 2017-03-17
  peak 2018-01-26  trough 2020-03-20  -37.0%  breadth low 10.2 (2020-03-20)  at trough 10.2  end 2021-11-19
  peak 2024-09-13  trough 2025-03-21  -19.9%  breadth low 29.1 (2025-04-11)  at trough 31.4  end 2025-08-15
  peak 2026-01-15  trough 2026-11-06  -44.4%  breadth low 15.4 (2026-12-16)  at trough 16.3  end open

Correction line   = median low of 6 ≥10% episodes = 24.1
Accumulation line = median low of 4 ≥20% episodes = 19.7

base: every week  +26w +2.1%  +52w +4.8%  (794/768 weeks)
  < 10: never
  < 15:  1.1% of weeks, 100% in a ≥10% drawdown, reached by 1/6 episodes; entries 1 (2020-03) → +26w +2.2% +52w +29.6%; any week under: +26w +12.0%
  < 20:  3.5% of weeks, 100% in a ≥10% drawdown, reached by 2/6 episodes; entries 3 (2020-02 2026-06 2026-10) → +26w -2.6% +52w +14.5%; any week under: +26w +9.8%
  < 24:  5.9% of weeks, 85% in a ≥10% drawdown, reached by 3/6 episodes; entries 5 (2015-08 2020-01 2023-03 2024-04 2026-06) → +26w +1.2% +52w +7.0%; any week under: +26w +7.4%
  < 25:  7.0% of weeks, 81% in a ≥10% drawdown, reached by 4/6 episodes; entries 6 (2014-01 2015-08 2020-01 2023-03 2024-04 2026-05) → +26w +1.8% +52w +9.8%; any week under: +26w +6.4%
  < 30: 15.6% of weeks, 67% in a ≥10% drawdown, reached by 5/6 episodes; entries 8 (2013-08 2015-08 2018-10 2019-11 2023-01 2024-01 2025-04 2026-05) → +26w +1.9% +52w +9.0%; any week under: +26w +6.5%
  < 35: 26.5% of weeks, 59% in a ≥10% drawdown, reached by 5/6 episodes; entries 8 (2013-08 2015-04 2018-07 2019-11 2022-07 2023-11 2025-02 2026-05) → +26w +0.1% +52w +5.8%; any week under: +26w +5.0%

by year (min / median / max):
  2011  37.8 / 60.7 / 71.5
  2012  47.7 / 56.0 / 69.0
  2013  25.7 / 49.6 / 68.7
  2014  24.2 / 50.9 / 62.5
  2015  24.0 / 32.4 / 52.1
  2016  28.6 / 53.3 / 69.8
  2017  39.4 / 52.7 / 59.4
  2018  29.4 / 40.9 / 56.0
  2019  28.0 / 44.8 / 57.8
  2020  10.2 / 28.6 / 67.5
  2021  47.9 / 57.5 / 67.9
  2022  31.9 / 40.4 / 53.1
  2023  23.0 / 33.1 / 41.7
  2024  22.2 / 33.0 / 58.5
  2025  29.1 / 51.5 / 78.1
  2026  15.4 / 32.2 / 80.9
```

**Reading it**
- Under 20% has only ever happened inside a ≥10% IHSG drawdown (2020, 2026), but only 2 of 6 episodes reached it: it marks a washout, not every correction.
- Under 24%: 85% of weeks inside a ≥10% drawdown. The rest are 2023–24, when breadth sank while the mega-caps held the index up.
- As a timing signal it's thin: first entries under 20% gave −2.6% over 26 weeks (3 entries; 2026's two have no 52-week result yet). In 2026 it broke 20% in June and the IHSG kept falling to November.
- The level drifts lower over time (2011–12 median ~58%, 2023–24 ~33%): delisted companies are only in the list from 2025 (survivorship flatters the older readings), and the count grew from 335 to 788 stocks, many floor-priced and illiquid.
- Six episodes is a small sample. Re-derive after new episodes; don't tune the lines to forward returns.
