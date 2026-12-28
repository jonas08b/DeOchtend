// Gedeelde helpers voor /api/outlook.js en /api/summary.js.
// Bestanden die met "_" beginnen worden door Vercel niet als route uitgerold
// (zelfde aanpak als _rss.js in dit project).

import { GoogleGenAI } from '@google/genai';

// Volgorde van modellen om te proberen: eerst de snelste/goedkoopste, daarna
// steeds iets zwaardere modellen als fallback bij overbelasting (503).
export const MODEL_FALLBACK_CHAIN = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash'
];

export function getAi() {
  if (!process.env.GEMINI_API_KEY) return null;
  return new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
}

// Probeert een Gemini-aanroep, met retries (exponentiële backoff) per model,
// en valt daarna terug op het volgende model in de keten. Gooit pas een fout
// als ALLE modellen en pogingen zijn uitgeput.
export async function generateContentWithFallback(ai, prompt, {
  models = MODEL_FALLBACK_CHAIN,
  maxRetriesPerModel = 2,
  baseDelayMs = 1500
} = {}) {
  let lastError;

  for (const model of models) {
    for (let attempt = 0; attempt <= maxRetriesPerModel; attempt++) {
      try {
        const response = await ai.models.generateContent({
          model,
          contents: prompt,
          config: { responseMimeType: 'application/json' }
        });
        if (attempt > 0 || model !== models[0]) {
          console.log(`Gelukt met model "${model}" na fallback/retry.`);
        }
        return response;
      } catch (err) {
        lastError = err;
        const status = err?.status ?? err?.code;
        const message = String(err?.message || '');
        const isOverloaded = status === 503 || /UNAVAILABLE/i.test(message) || /high demand/i.test(message);

        if (!isOverloaded) {
          // Andere soort fout (bv. 400 verkeerde prompt): meteen stoppen, niet blijven proberen.
          throw err;
        }

        if (attempt < maxRetriesPerModel) {
          const delay = baseDelayMs * 2 ** attempt;
          console.warn(`Model "${model}" overbelast (poging ${attempt + 1}/${maxRetriesPerModel + 1}), ${delay}ms wachten...`);
          await new Promise(resolve => setTimeout(resolve, delay));
        } else {
          console.warn(`Model "${model}" blijft overbelast, probeer volgend fallback-model...`);
        }
      }
    }
  }

  throw lastError;
}

// Kleine helper om tekst veilig in HTML-attributen/inhoud te zetten.
export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
