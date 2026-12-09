// The site's sections, in nav order. Base.astro builds the header and footer
// from this, and scripts/og-images.mjs the link-preview cards (public/og/<id>.png
// — re-run it when a headline or dek here changes). Adding a section is one
// entry here.
export const SECTIONS = [
  { id: 'map', href: '/', name: 'Market Map',
    headline: 'What moved the Jakarta market',
    dek: 'Who moved the IHSG and by how many points, the session map, top lists and sector rotation.' },
  { id: 'breadth', href: '/breadth.html', name: 'Breadth & Momentum',
    headline: "How broad the market's move is",
    dek: 'How many IDX stocks rose, the breadth line, the Zweig Breadth Thrust, Stochastic and Shinohara.' },
  { id: 'valuation', href: '/valuation.html', name: 'Valuation',
    headline: 'What the market costs',
    dek: "The IHSG's P/E, P/BV, dividend yield and DCF value, sector by sector, and every company against its sector." },
  { id: 'sentiment', href: '/sentiment.html', name: 'Sentiment',
    headline: 'What the news means for the market',
    dek: "The day's Indonesian financial news, grouped into events and scored, with the market's own move set aside." },
  { id: 'trend', href: '/ma200w.html', name: 'Trend Line',
    headline: 'The market against its 200-week line',
    dek: 'The IHSG and every IDX stock against its own 200-week average: how far above or below, which way, and who just crossed.' },
  { id: 'bandar', href: '/bandarmology.html', name: 'Bandarmology',
    headline: "Who's buying big, who's selling",
    dek: 'Big-money pressure, foreign flow and churn on the actively traded IDX stocks, from the daily broker summary.' },
];
