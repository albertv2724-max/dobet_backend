// Pizarra automática (solo IA + manual).
// Después del cierre de cada lotería, el agente de IA (Claude) busca el resultado en las páginas permitidas.
// Nada se aprueba solo: todo queda como sugerencia hasta que el administrador lo aprueba en su pizarra.
// Si la IA no lo encuentra, la oficina lo digita a mano.
import { q, TZ } from './db.js';
import { aiFindResult } from './results-ai.js';
import { waNotifyPending } from './whatsapp.js';
import { startEnloteriaWorker } from './enloteria.js';

export const DEFAULT_SETTINGS = {
  apiEnabled: true,
  aiEnabled: true, aiModel: 'claude-haiku-5-5',
  aiAfterMin: 5, retryMin: 10, giveUpMin: 180, aiMaxPerDay: 3,
  aiSources: ['enloteria.com', 'loteka.com.do', 'leidsa.com', 'laprimera.do', 'loteriasdominicanas.com'],
};
export const MAX_AI_SOURCES = 6;
/** Deja solo el dominio (sin https://, www ni ruta); devuelve '' si no parece un dominio. */
export function cleanDomain(v) {
  const d = String(v || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#\s]/)[0];
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d) && d.length <= 80 ? d : '';
}
export const AI_DOMAINS = ['enloteria.com', 'loteka.com.do', 'leidsa.com', 'laprimera.do', 'loteriasdominicanas.com', 'conectate.com.do'];

export async function getSettings() {
  const r = (await q("select value from app_settings where key = 'auto_results'")).rows[0];
  return { ...DEFAULT_SETTINGS, ...(r?.value || {}) };
}

async function log(date, lotteryId, method, ok, message) {
  await q('insert into result_fetch_log (business_date, lottery_id, method, ok, message) values ($1,$2,$3,$4,$5)',
    [date, lotteryId, method, ok, String(message).slice(0, 500)]);
}

const valid = (nums) => nums.length === 3 && nums.every((n) => /^\d{2}$/.test(n)) && new Set(nums).size === 3;

/**
 * Una vuelta. Revisa las loterías con "Auto Premio" que ya cerraron hoy y todavía no tienen sugerencia.
 * opts: { aiFn, notifyFn, only: [ids], dryRun }  (dryRun = "Probar ahora": no guarda nada y lo intenta aunque no haya cerrado)
 */
export async function runReader(opts = {}) {
  const aiFn = opts.aiFn || aiFindResult;
  const st = await getSettings();
  const today = (await q('select (now() at time zone $1)::date::text as d', [TZ])).rows[0].d;
  const lots = (await q(
    `select l.id, l.name, l.source_name,
            extract(epoch from (now() at time zone $1) - ((now() at time zone $1)::date + lottery_close_today(l, $1))) / 60 as mins_since_close,
            (select 1 from result_suggestions s where s.business_date = $2 and s.lottery_id = l.id limit 1) as has_sug,
            (select max(at) from result_fetch_log g where g.business_date = $2 and g.lottery_id = l.id and g.method = 'ia') as last_ia,
            (select count(*)::int from result_fetch_log g where g.business_date = $2 and g.lottery_id = l.id and g.method = 'ia') as ia_count
       from lotteries l
      where l.active and l.auto_prize and lottery_plays_today(l, $1)
        and ($3::text[] is null or l.id = any($3::text[]))
      order by l.sort`,
    [TZ, today, opts.only || null],
  )).rows;

  const minsAgo = (ts) => (ts ? (Date.now() - new Date(ts).getTime()) / 60000 : Infinity);
  const ready = st.aiEnabled && !!process.env.ANTHROPIC_API_KEY;
  const out = [];

  for (const l of lots) {
    const since = Number(l.mins_since_close);
    const r = { id: l.id, name: l.name, sourceName: l.source_name || l.name };
    out.push(r);
    if (!ready) { r.status = st.aiEnabled ? 'Falta la clave de la IA en Render' : 'La IA está desactivada'; continue; }
    if (!opts.dryRun) {
      if (since < st.aiAfterMin) { r.status = 'Todavía no cierra'; continue; }
      if (since > st.giveUpMin) { r.status = 'Se agotó el tiempo de búsqueda'; continue; }
      if (l.has_sug) { r.status = 'Ya tiene sugerencia'; continue; }
      if (l.ia_count >= st.aiMaxPerDay) { r.status = 'Se agotaron los intentos del día'; continue; }
      if (minsAgo(l.last_ia) < st.retryMin - 0.5) { r.status = 'Esperando el próximo intento'; continue; }
    }
    try {
      const ai = await aiFn({ lotteryName: l.name, sourceName: r.sourceName, date: today, model: st.aiModel, domains: st.aiSources });
      if (ai.found && valid([ai.b1, ai.b2, ai.b3])) {
        r.found = { nums: [ai.b1, ai.b2, ai.b3], agree: null, sources: ai.source || 'IA', note: ai.evidence || null };
        r.status = 'Encontrado por la IA';
        if (!opts.dryRun) {
          await q(`insert into result_suggestions (business_date, lottery_id, b1, b2, b3, method, agree, sources, source_url, note)
                   values ($1,$2,$3,$4,$5,'ia',null,$6,$7,$8) on conflict do nothing`,
          [today, l.id, ai.b1, ai.b2, ai.b3, ai.source || 'IA', ai.sourceUrl, ai.evidence || null]);
          await log(today, l.id, 'ia', true, `${ai.b1}-${ai.b2}-${ai.b3} (${ai.sourceUrl})`);
        }
      } else {
        r.message = ai.reason || 'La IA no encontró el resultado';
        r.status = 'Sin resultado';
        if (!opts.dryRun) await log(today, l.id, 'ia', false, r.message);
      }
    } catch (e) {
      r.message = `Error de la IA: ${e.message}`;
      r.status = 'Error';
      if (!opts.dryRun) await log(today, l.id, 'ia', false, r.message);
    }
  }
  // avisar por WhatsApp lo que se encontró en esta vuelta
  if (!opts.dryRun) await (opts.notifyFn || waNotifyPending)().catch((e) => console.error('WhatsApp:', e.message));
  return { date: today, lotteries: out };
}

let timer = null;
/** Arranca la revisión automática cada 2 minutos (cada lotería respeta sus propios tiempos). */
export function startResultsWorker() {
  if (timer || process.env.AUTO_RESULTS === 'off') return;
  startEnloteriaWorker();
  const tick = () => runReader().catch((e) => console.error('Pizarra automática:', e.message));
  timer = setInterval(tick, 2 * 60 * 1000);
  setTimeout(tick, 15000);
}
