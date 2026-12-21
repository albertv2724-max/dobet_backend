// Agente de IA de rescate: le pide a Claude que busque el resultado oficial en las páginas permitidas.
// Solo sugiere: debe devolver la página de donde sacó los números y el texto que lo prueba.
import { AI_DOMAINS } from './results-reader.js';

const SYSTEM = `Eres un asistente que busca resultados de loterías de República Dominicana.
Busca SOLO en las páginas permitidas. Responde ÚNICAMENTE con un objeto JSON, sin texto antes ni después:
{"found": true|false, "b1": "NN", "b2": "NN", "b3": "NN", "source_url": "https://...", "evidence": "texto copiado de la página que muestra la fecha y los números", "reason": "si no lo encontraste, por qué"}
Reglas: el resultado debe ser de la fecha pedida exactamente; los números son de 2 dígitos (00 a 99);
si no estás seguro o no ves la fecha, responde found=false. Nunca inventes números.`;

export async function aiFindResult({ lotteryName, sourceName, date, model, domains }, fetchFn = globalThis.fetch) {
  const DOMAINS = Array.isArray(domains) && domains.length ? domains : AI_DOMAINS;
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('Falta ANTHROPIC_API_KEY');
  const res = await fetchFn('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: model || 'claude-haiku-5-5',
      max_tokens: 1500,
      system: SYSTEM,
      tools: [
        { type: 'web_search_20250305', name: 'web_search', max_uses: 2, allowed_domains: DOMAINS },
        { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 4, allowed_domains: DOMAINS },
      ],
      messages: [{ role: 'user', content: `Busca el resultado (1ro, 2do y 3ro) de la lotería "${lotteryName}" (en enloteria.com aparece como "${sourceName}") del día ${date}. Páginas permitidas: ${DOMAINS.join(', ')}.` }],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  const text = (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return { found: false, reason: 'La IA no respondió en el formato pedido' };
  let j;
  try { j = JSON.parse(m[0]); } catch { return { found: false, reason: 'Respuesta de la IA ilegible' }; }
  if (!j.found) return { found: false, reason: j.reason || 'No encontrado' };
  let host = '';
  try { host = new URL(j.source_url).hostname.replace(/^www\./, ''); } catch { /* inválida */ }
  // Solo se acepta si dice de qué página permitida lo sacó
  if (!DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) return { found: false, reason: `Fuente no permitida: ${j.source_url || 'ninguna'}` };
  const two = (v) => String(v ?? '').padStart(2, '0');
  return { found: true, b1: two(j.b1), b2: two(j.b2), b3: two(j.b3), sourceUrl: j.source_url, source: host, evidence: String(j.evidence || '').slice(0, 300) };
}
