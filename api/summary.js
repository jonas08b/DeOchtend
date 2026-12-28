// GET /api/summary
// Wordt elke vrijdag om 6:45 Belgische tijd "warmgedraaid" door een Vercel
// Cron Job (zie vercel.json). De response wordt daarna 24u gecached
// (Cache-Control s-maxage), zodat de knop in de app de rest van de dag de
// al-gegenereerde pagina serveert i.p.v. telkens opnieuw Gemini aan te roepen.

import Parser from 'rss-parser';
import { generateContentWithFallback, escapeHtml, getAi } from './_weeklyAi.js';

const parser = new Parser();

// Pas deze lijst aan met jouw favoriete (gratis) RSS-feeds
const FEEDS = [
  { name: 'Reuters Business', url: 'https://feeds.reuters.com/reuters/businessNews' },
  { name: 'CNBC World', url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362' },
  { name: 'BBC Business', url: 'https://feeds.bbci.co.uk/news/business/rss.xml' },
  { name: 'FT Markets', url: 'https://www.ft.com/markets?format=rss' }
];

// Stap 1: Haal artikelen van de laatste 7 dagen op & verwijder dubbels
async function fetchRecentArticles() {
  const sevenDaysAgo = new Date();
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

  const seenTitles = new Set();
  const articles = [];

  // Haal alle feeds parallel op i.p.v. sequentieel, scheelt latency.
  const results = await Promise.allSettled(
    FEEDS.map(feedInfo => parser.parseURL(feedInfo.url).then(feed => ({ feedInfo, feed })))
  );

  for (const result of results) {
    if (result.status === 'rejected') {
      const feedInfo = FEEDS[results.indexOf(result)];
      console.warn(`Kon feed niet ophalen (${feedInfo?.name ?? 'onbekend'}):`, result.reason?.message);
      continue;
    }

    const { feedInfo, feed } = result.value;
    for (const item of feed.items) {
      const pubDate = item.pubDate ? new Date(item.pubDate) : new Date();
      if (pubDate < sevenDaysAgo) continue;

      const cleanTitle = (item.title || '').trim();
      if (!cleanTitle || seenTitles.has(cleanTitle.toLowerCase())) continue;

      seenTitles.add(cleanTitle.toLowerCase());
      articles.push({
        id: articles.length + 1,
        source: feedInfo.name,
        title: cleanTitle,
        snippet: (item.contentSnippet || '').slice(0, 200).replace(/\n/g, ' '),
        date: pubDate.toISOString().split('T')[0],
        link: item.link
      });
    }
  }

  return articles;
}

// Stap 2: Stuur ALLEEN koppen + snippets (superweinig tokens!) om top 5 te kiezen
async function selectTop5Topics(ai, articles) {
  const compactList = articles
    .map(a => `[${a.id}] (${a.source}, ${a.date}) ${a.title} — ${a.snippet}`)
    .join('\n');

  const prompt = `
Je bent een financiële hoofdredacteur. Hieronder staan nieuwsartikelen van de afgelopen 7 dagen.
Groepeer dubbele verhalen en kies de 5 BELANGRIJKSTE macro-economische, geopolitieke of marktbeïnvloedende thema's van deze week.

Geef UITSLUITEND geldig JSON terug in exact dit formaat:
[
  {
    "topic": "Korte, krachtige kop (max 5 woorden)",
    "articleIds": [1, 4, 12]
  }
]

Artikelen:
${compactList}
`;

  const response = await generateContentWithFallback(ai, prompt);

  try {
    return JSON.parse(response.text);
  } catch (err) {
    console.error('Kon modelrespons niet als JSON parsen (selectTop5Topics):', response.text);
    throw new Error('Ongeldige JSON-respons van het model bij het selecteren van topics.');
  }
}

// Stap 3: Schrijf de Bloomberg Terminal-stijl samenvatting voor de gekozen 5 thema's
async function generateSummary(ai, topics, allArticles) {
  const selectedContext = topics.map((t, index) => {
    const matched = t.articleIds
      .map(id => allArticles.find(a => a.id === id))
      .filter(Boolean);

    const details = matched
      .map(m => `- [${m.id}] (${m.source}, ${m.date}) ${m.title}: ${m.snippet}`)
      .join('\n');

    return `### ${index + 1}. ${t.topic}\n${details}`;
  }).join('\n\n');

  const prompt = `
Je bent een redacteur in de stijl van een Bloomberg Terminal ("5 Things That Happened This Week").
Maak op basis van de geselecteerde verhalen hieronder een strak overzicht.

Regels per thema:
- Gebruik exact 3 korte, feitelijke bulletpoints.
- Noem concrete cijfers, data of namen die in de bronnen staan (geen verzinsels).
- Eindig elke bullet met de bron(nen) in een aparte array. Gebruik voor elke bron het
  exacte nummer tussen [ ] van het artikel waar de bullet op gebaseerd is, zodat elke
  bron terug te linken is naar het juiste artikel.

Geef UITSLUITEND geldig JSON terug in dit formaat:
[
  {
    "number": 1,
    "title": "Hormuz: War, No Deal",
    "bullets": [
      {
        "text": "Korte feitelijke zin met cijfers.",
        "sources": [ { "name": "Reuters Business", "articleId": 4 } ]
      }
    ]
  }
]

Bronnen:
${selectedContext}
`;

  const response = await generateContentWithFallback(ai, prompt);

  try {
    return JSON.parse(response.text);
  } catch (err) {
    console.error('Kon modelrespons niet als JSON parsen (generateSummary):', response.text);
    throw new Error('Ongeldige JSON-respons van het model bij het genereren van de samenvatting.');
  }
}

// Stap 4: Render als Bloomberg Terminal HTML
// articlesById: Map van artikel-id -> artikel (met o.a. .link), zodat elke
// bron-badge naar het juiste originele artikel kan linken.
function renderHtml(items, articlesById) {
  const renderBadge = (source) => {
    // source kan een object zijn ({ name, articleId }) of, als fallback,
    // gewoon een string (bv. als het model toch een oud formaat teruggeeft).
    const name = typeof source === 'string' ? source : source?.name;
    const articleId = typeof source === 'object' ? source?.articleId : undefined;
    const article = articleId != null ? articlesById.get(articleId) : undefined;

    if (!name) return '';

    if (article?.link) {
      return `<a class="badge" href="${escapeHtml(article.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(name)}</a>`;
    }
    // Geen (geldige) link gevonden: toon de badge nog steeds, maar niet klikbaar.
    return `<span class="badge">${escapeHtml(name)}</span>`;
  };

  const sections = items.map(item => `
    <div class="item">
      <h2>${item.number}. ${escapeHtml(item.title)}</h2>
      <ul>
        ${item.bullets.map(b => `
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
  <title>5 Things That Happened This Week</title>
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
    a.badge {
      cursor: pointer;
    }
    a.badge:hover {
      background: #3a3a3a;
      color: #fff;
      text-decoration: underline;
    }
  </style>
</head>
<body>
  <h1>5 Things That Happened This Week</h1>
  ${sections}
</body>
</html>`;
}

export default async function handler(req, res) {
  // Eenmaal gegenereerd (door de cron op vrijdagochtend), blijft dit 24u op
  // Vercel's edge cache staan zodat de knop in de app de rest van de dag
  // dezelfde pagina toont zonder opnieuw Gemini aan te roepen.
  res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=43200');

  try {
    const ai = getAi();
    if (!ai) {
      res.status(500).send('GEMINI_API_KEY ontbreekt. Zet deze in de Vercel projectinstellingen (Settings → Environment Variables) en redeploy.');
      return;
    }

    const articles = await fetchRecentArticles();
    if (articles.length === 0) {
      res.status(200).send('<p style="font-family: monospace;">Geen artikelen gevonden in de laatste 7 dagen.</p>');
      return;
    }

    const top5 = await selectTop5Topics(ai, articles);
    const summary = await generateSummary(ai, top5, articles);
    const articlesById = new Map(articles.map(a => [a.id, a]));
    const html = renderHtml(summary, articlesById);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(html);
  } catch (err) {
    console.error(err);
    res.status(500).send(`Er ging iets mis: ${err.message}`);
  }
}
