// GET /api/outlook
// Wordt elke maandag om 6:45 Belgische tijd "warmgedraaid" door een Vercel
// Cron Job (zie vercel.json). De response wordt daarna 24u gecached
// (Cache-Control s-maxage), zodat de knop in de app de rest van de dag de
// al-gegenereerde pagina serveert i.p.v. telkens opnieuw Gemini aan te roepen.

import Parser from 'rss-parser';
import { generateContentWithFallback, escapeHtml, getAi } from './_weeklyAi.js';

const parser = new Parser();

// Aparte vooruitblik- / agenda-feeds (optioneel, maar sterk aanbevolen)
const LOOKAHEAD_FEEDS = [
  // { name: 'CNBC Investing', url: '...' },
  // { name: 'Earnings Preview', url: '...' }
];

// Bestaande nieuwsfeeds: hier filteren we specifiek op toekomstgerichte items
const NEWS_FEEDS = [
  { name: 'Reuters Business', url: 'https://feeds.reuters.com/reuters/businessNews' },
  { name: 'CNBC World', url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362' },
  { name: 'BBC Business', url: 'https://feeds.bbci.co.uk/news/business/rss.xml' },
  { name: 'FT Markets', url: 'https://www.ft.com/markets?format=rss' }
];

// Trefwoorden om in gewone RSS-feeds vooral vooruitblikken/events eruit te vissen
const FORWARD_LOOKING_REGEX = /\b(week ahead|look ahead|preview|upcoming|scheduled|this week|next week|expected to|set to|due to|ahead of|to watch|deadline|meeting|decision|vote|summit|hearing|earnings|cpi|gdp|payroll|jobs report|rate decision|fed|ecb|opec)\b/i;

function getWeekWindow(date = new Date()) {
  const start = new Date(date);
  const end = new Date(date);
  end.setDate(end.getDate() + 7);
  return {
    todayIso: start.toISOString().split('T')[0],
    endIso: end.toISOString().split('T')[0]
  };
}

async function fetchItemsFromFeeds(feeds, { daysBack = 5, maxPerFeed = 30, idOffset = 0 } = {}) {
  const cutoff = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);
  const seenTitles = new Set();
  const items = [];

  // Haal alle feeds parallel op i.p.v. sequentieel, scheelt latency.
  const results = await Promise.allSettled(
    feeds.map(feedInfo => parser.parseURL(feedInfo.url).then(feed => ({ feedInfo, feed })))
  );

  for (const result of results) {
    if (result.status === 'rejected') {
      const feedInfo = feeds[results.indexOf(result)];
      console.warn(`Kon feed niet ophalen (${feedInfo?.name ?? 'onbekend'}):`, result.reason?.message);
      continue;
    }

    const { feedInfo, feed } = result.value;
    let count = 0;

    for (const item of feed.items) {
      if (count >= maxPerFeed) break;

      const pubDate = item.pubDate ? new Date(item.pubDate) : new Date();
      if (pubDate < cutoff) continue;

      const cleanTitle = (item.title || '').trim();
      if (!cleanTitle || seenTitles.has(cleanTitle.toLowerCase())) continue;

      const snippet = (item.contentSnippet || '').slice(0, 200).replace(/\n/g, ' ');
      seenTitles.add(cleanTitle.toLowerCase());
      items.push({
        id: idOffset + items.length + 1,
        source: feedInfo.name,
        title: cleanTitle,
        snippet,
        date: pubDate.toISOString().split('T')[0],
        link: item.link,
        isForwardLooking: FORWARD_LOOKING_REGEX.test(`${cleanTitle} ${snippet}`)
      });
      count++;
    }
  }

  return items;
}

// 1 enkele API-call: selecteer de 5 belangrijkste vooruitblikken én schrijf direct in terminal-stijl
async function generateOutlook(ai, items, weekWindow) {
  const compactList = items
    .map(a => `[${a.id}] (${a.source}, ${a.date}${a.isForwardLooking ? ', FORWARD' : ''}) ${a.title} — ${a.snippet}`)
    .join('\n');

  const prompt = `
Je bent een financiële redacteur in de stijl van een Bloomberg Terminal ("5 Things to Watch This Week").
Periode: ${weekWindow.todayIso} t/m ${weekWindow.endIso}.

Opdracht:
Kies uit de artikelen hieronder de 5 BELANGRIJKSTE aankomende gebeurtenissen, deadlines, publicaties, beslissingen of openstaande triggers voor de komende week. Geef sterk de voorkeur aan items gemarkeerd met FORWARD.

Strikte anti-herhaling regels:
- Schrijf een echte vooruitblik, GEEN terugblik.
- Begin bullets NIET met wat er vorige week al is gebeurd, tenzij er deze week een concreet vervolgmoment of nieuwe test/beslissing aankomt.
- Gebruik exact 3 korte, feitelijke bullets per thema:
  1) Wat er deze week op de agenda staat of getest wordt (noem dag/datum als die in de bron staat).
  2) Welke markten, sectoren of landen hier het meest gevoelig voor zijn.
  3) Het belangrijkste risico, scenario of waar beleggers op letten.
- Verzin GEEN uitkomsten, cijfers of exacte data die niet in de bronnen staan.
- Koppel elke bullet met het exacte [articleId] in de "sources"-array.

Geef UITSLUITEND geldig JSON terug in exact dit formaat:
[
  {
    "number": 1,
    "title": "Korte, krachtige kop (max 5 woorden)",
    "bullets": [
      {
        "text": "Korte vooruitblik-zin.",
        "sources": [ { "name": "CNBC World", "articleId": 4 } ]
      }
    ]
  }
]

Artikelen:
${compactList}
`;

  const response = await generateContentWithFallback(ai, prompt);

  try {
    return JSON.parse(response.text);
  } catch (err) {
    console.error('Kon modelrespons niet als JSON parsen (generateOutlook):', response.text);
    throw new Error('Ongeldige JSON-respons van het model bij het genereren van de vooruitblik.');
  }
}

function renderHtml(items, itemsById, weekWindow) {
  const renderBadge = (source) => {
    const name = typeof source === 'string' ? source : source?.name;
    const articleId = typeof source === 'object' ? source?.articleId : undefined;
    const article = articleId != null ? itemsById.get(articleId) : undefined;

    if (!name) return '';
    if (article?.link) {
      return `<a class="badge" href="${escapeHtml(article.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(name)}</a>`;
    }
    return `<span class="badge">${escapeHtml(name)}</span>`;
  };

  const sections = items.map(item => `
    <div class="item">
      <h2>${item.number}. ${escapeHtml(item.title)}</h2>
      <ul>
        ${(item.bullets || []).map(b => `
          <li>
            ${escapeHtml(b.text)}
            ${(b.sources || []).map(renderBadge).join(' ')}
          </li>
        `).join('')}
      </ul>
    </div>
  `).join('');

  return `<!DOCTYPE html>
<html lang="nl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>5 Things to Watch This Week (${weekWindow.todayIso} – ${weekWindow.endIso})</title>
  <style>
    body {
      background: #000;
      color: #e5e5e5;
      font-family: "Courier New", Consolas, monospace;
      padding: 24px;
      max-width: 780px;
      margin: 0 auto;
    }
    h1 {
      color: #ff9900;
      font-size: 18px;
      border-bottom: 1px solid #444;
      padding-bottom: 8px;
      margin-bottom: 4px;
    }
    .sub {
      color: #888;
      font-size: 12px;
      margin-bottom: 16px;
    }
    .item {
      border-bottom: 1px solid #333;
      padding: 12px 0;
    }
    h2 {
      color: #fff;
      font-size: 15px;
      margin: 0 0 8px 0;
    }
    ul {
      margin: 0;
      padding-left: 18px;
    }
    li {
      margin-bottom: 6px;
      line-height: 1.45;
      font-size: 13.5px;
    }
    .badge {
      display: inline-block;
      background: #2b2b2b;
      color: #aaa;
      font-size: 11px;
      padding: 1px 6px;
      border-radius: 2px;
      margin-left: 6px;
      vertical-align: middle;
      text-decoration: none;
    }
    a.badge:hover {
      background: #3a3a3a;
      color: #fff;
      text-decoration: underline;
    }
  </style>
</head>
<body>
  <h1>5 Things to Watch This Week</h1>
  <div class="sub">${escapeHtml(weekWindow.todayIso)} – ${escapeHtml(weekWindow.endIso)}</div>
  ${sections}
</body>
</html>`;
}

export default async function handler(req, res) {
  // Eenmaal gegenereerd (door de cron op maandagochtend), blijft dit 24u op
  // Vercel's edge cache staan zodat de knop in de app de rest van de dag
  // dezelfde pagina toont zonder opnieuw Gemini aan te roepen.
  res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=43200');

  try {
    const ai = getAi();
    if (!ai) {
      res.status(500).send('GEMINI_API_KEY ontbreekt. Zet deze in de Vercel projectinstellingen (Settings → Environment Variables) en redeploy.');
      return;
    }

    const weekWindow = getWeekWindow(new Date());

    const lookaheadItems = await fetchItemsFromFeeds(LOOKAHEAD_FEEDS, { daysBack: 7, maxPerFeed: 30, idOffset: 0 });
    const newsItems = await fetchItemsFromFeeds(NEWS_FEEDS, { daysBack: 4, maxPerFeed: 25, idOffset: lookaheadItems.length });

    // Geef voorrang aan expliciet toekomstgerichte artikelen om overlap met summary.js te minimaliseren
    const forwardItems = newsItems.filter(item => item.isForwardLooking);
    const pool = [...lookaheadItems, ...(forwardItems.length >= 10 ? forwardItems : newsItems)].slice(0, 60);

    if (pool.length === 0) {
      res.status(200).send('<p style="font-family: monospace;">Geen artikelen gevonden voor de vooruitblik.</p>');
      return;
    }

    const outlook = await generateOutlook(ai, pool, weekWindow);
    const itemsById = new Map(pool.map(a => [a.id, a]));
    const html = renderHtml(outlook, itemsById, weekWindow);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
  } catch (err) {
    console.error(err);
    res.status(500).send(`Er ging iets mis: ${err.message}`);
  }
}
