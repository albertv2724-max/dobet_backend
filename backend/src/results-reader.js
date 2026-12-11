// Pizarra automática.
// 1) El programa lee enloteria.com (y una segunda fuente si se configuró) después del cierre de cada lotería.
// 2) Si a los N minutos no tiene resultado, el agente de IA (Claude) lo busca en las páginas permitidas.
// Nada se aprueba solo: todo queda como sugerencia hasta que el administrador lo aprueba en su pizarra.
import { q, TZ } from './db.js';
import { aiFindResult } from './results-ai.js';
import { waNotifyPending } from './whatsapp.js';

export const DEFAULT_SETTINGS = {
  programEnabled: true, aiEnabled: false, aiModel: 'claude-haiku-5-5',
  waitMin: 5, retryMin: 5, aiAfterMin: 30, giveUpMin: 180, aiMaxPerDay: 3,
};
export const SOURCE_URLS = {
  enloteria: 'https://enloteria.com/',
  loteka: 'https://loteka.com.do/',
};
export const AI_DOMAINS = ['enloteria.com', 'loteka.com.do', 'leidsa.com', 'laprimera.do', 'loteriasdominicanas.com', 'conectate.com.do'];

const MONTHS = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, oct: 10, nov: 11, dic: 12 };
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Convierte el HTML en líneas de texto (sin scripts ni estilos). */
export function htmlToLines(html) {
  return String(html || '')
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function parseSpanishDate(line) {
  const m = /(\d{1,2})\s+(ene|feb|mar|abr|may|jun|jul|ago|sep|oct|nov|dic)[a-z.]*,?\s+(\d{4})/i.exec(norm(line));
  if (m) return `${m[3]}-${String(MONTHS[m[2]]).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const d = /(\d{1,2})[/-](\d{1,2})[/-](\d{4})/.exec(line);
  if (d) return `${d[3]}-${d[2].padStart(2, '0')}-${d[1].padStart(2, '0')}`;
  return null;
}

/**
 * Busca en las líneas el bloque de una lotería: su nombre, luego la fecha y luego 3 números de 2 dígitos.
 * Devuelve el bloque de la fecha pedida (la página también trae los de "Ayer").
 */
export function findResult(lines, name, date, { window = 40 } = {}) {
  const want = norm(name);
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    if (norm(lines[i]) !== want) continue;
    let d = null; const nums = [];
    for (let j = i + 1; j < Math.min(lines.length, i + window) && nums.length < 3; j++) {
      const line = lines[j];
      if (!d) { d = parseSpanishDate(line); if (d) continue; }
      if (!d) continue;
      if (parseSpanishDate(line)) break; // empezó el bloque de otra lotería
      const m = /^(?:(?:1er|2do|3er|1ro|2do|3ro)\.?\s*)?(\d{2})$/i.exec(line);
      if (m) nums.push(m[1]);
    }
    if (d && nums.length === 3) found.push({ date: d, nums });
  }
  return found.find((x) => x.date === date) || null;
}

async function fetchText(url, fetchFn) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetchFn(url, { signal: ctl.signal, headers: { 'user-agent': 'Mozilla/5.0 (DObet pizarra)', accept: 'text/html' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally { clearTimeout(t); }
}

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
 * Una vuelta del programa. Revisa las loterías con "Auto Premio" que ya cerraron hoy y todavía no tienen sugerencia.
 * opts: { fetchFn, aiFn, now, only: [ids], dryRun }  (dryRun = "Probar ahora": no guarda nada y lo intenta aunque no haya cerrado)
 */
export async function runReader(opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const aiFn = opts.aiFn || aiFindResult;
  const st = await getSettings();
  const today = (await q('select (now() at time zone $1)::date::text as d', [TZ])).rows[0].d;
  const lots = (await q(
    `select l.id, l.name, l.source_name, l.source2,
            extract(epoch from (now() at time zone $1) - ((now() at time zone $1)::date + lottery_close_today(l, $1))) / 60 as mins_since_close,
            (select 1 from result_suggestions s where s.business_date = $2 and s.lottery_id = l.id and s.method = 'programa') as has_prog,
            (select 1 from result_suggestions s where s.business_date = $2 and s.lottery_id = l.id and s.method = 'ia') as has_ia,
            (select max(at) from result_fetch_log g where g.business_date = $2 and g.lottery_id = l.id and g.method = 'programa') as last_prog,
            (select max(at) from result_fetch_log g where g.business_date = $2 and g.lottery_id = l.id and g.method = 'ia') as last_ia,
            (select count(*)::int from result_fetch_log g where g.business_date = $2 and g.lottery_id = l.id and g.method = 'ia') as ia_count
       from lotteries l
      where l.active and l.auto_prize and lottery_plays_today(l, $1)
        and ($3::text[] is null or l.id = any($3::text[]))
      order by l.sort`,
    [TZ, today, opts.only || null],
  )).rows;

  const pages = {};
  const page = async (key) => {
    if (!(key in pages)) {
      try { pages[key] = { lines: htmlToLines(await fetchText(SOURCE_URLS[key], fetchFn)) }; } catch (e) { pages[key] = { error: e.message }; }
    }
    return pages[key];
  };
  const minsAgo = (ts) => (ts ? (Date.now() - new Date(ts).getTime()) / 60000 : Infinity);
  const out = [];

  for (const l of lots) {
    const since = Number(l.mins_since_close);
    const r = { id: l.id, name: l.name, sourceName: l.source_name || l.name };
    out.push(r);
    if (!opts.dryRun) {
      if (since < st.waitMin) { r.status = 'Todavía no cierra'; continue; }
      if (since > st.giveUpMin) { r.status = 'Se agotó el tiempo de búsqueda'; continue; }
      if (l.has_prog || l.has_ia) { r.status = 'Ya tiene sugerencia'; continue; }
    }

    // ---- programa
    if (st.programEnabled && (opts.dryRun || minsAgo(l.last_prog) >= st.retryMin - 0.5)) {
      const p = await page('enloteria');
      let res = null;
      if (p.error) r.message = `No se pudo abrir enloteria.com: ${p.error}`;
      else {
        res = findResult(p.lines, r.sourceName, today);
        if (!res) r.message = `No apareció "${r.sourceName}" con fecha de hoy en enloteria.com`;
      }
      if (res && !valid(res.nums)) { r.message = `Números inválidos: ${res.nums.join(' ')}`; res = null; }
      if (res) {
        let agree = null; let sources = 'enloteria.com'; let note = null;
        if (l.source2) {
          const [key, label] = l.source2.split(':');
          const p2 = SOURCE_URLS[key] ? await page(key) : { error: 'fuente desconocida' };
          const r2 = p2.lines ? findResult(p2.lines, label || l.name, today) : null;
          if (r2) {
            agree = r2.nums.join() === res.nums.join();
            sources += `, ${key}`;
            if (!agree) note = `${key} dice ${r2.nums.join('-')}`;
          } else note = `Segunda fuente (${key}) sin resultado todavía`;
        }
        r.found = { nums: res.nums, agree, sources, note };
        r.status = agree === false ? 'Fuentes no coinciden' : 'Encontrado';
        if (!opts.dryRun) {
          await q(`insert into result_suggestions (business_date, lottery_id, b1, b2, b3, method, agree, sources, source_url, note)
                   values ($1,$2,$3,$4,$5,'programa',$6,$7,$8,$9) on conflict do nothing`,
          [today, l.id, ...res.nums, agree, sources, SOURCE_URLS.enloteria, note]);
          await log(today, l.id, 'programa', true, `${res.nums.join('-')} (${sources}${note ? `; ${note}` : ''})`);
        }
        continue;
      }
      if (!opts.dryRun) await log(today, l.id, 'programa', false, r.message);
      r.status = 'Sin resultado';
    }

    // ---- agente de IA (solo de rescate)
    const aiReady = st.aiEnabled && process.env.ANTHROPIC_API_KEY && !opts.dryRun
      && since >= st.aiAfterMin && l.ia_count < st.aiMaxPerDay && minsAgo(l.last_ia) >= st.aiAfterMin;
    if (aiReady) {
      try {
        const ai = await aiFn({ lotteryName: l.name, sourceName: r.sourceName, date: today, model: st.aiModel });
        if (ai.found && valid([ai.b1, ai.b2, ai.b3])) {
          await q(`insert into result_suggestions (business_date, lottery_id, b1, b2, b3, method, agree, sources, source_url, note)
                   values ($1,$2,$3,$4,$5,'ia',null,$6,$7,$8) on conflict do nothing`,
          [today, l.id, ai.b1, ai.b2, ai.b3, ai.source || 'IA', ai.sourceUrl, ai.evidence || null]);
          await log(today, l.id, 'ia', true, `${ai.b1}-${ai.b2}-${ai.b3} (${ai.sourceUrl})`);
          r.status = 'Sugerido por IA';
        } else {
          await log(today, l.id, 'ia', false, ai.reason || 'La IA no encontró el resultado');
        }
      } catch (e) {
        await log(today, l.id, 'ia', false, `Error de la IA: ${e.message}`);
      }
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
  const tick = () => runReader().catch((e) => console.error('Pizarra automática:', e.message));
  timer = setInterval(tick, 2 * 60 * 1000);
  setTimeout(tick, 15000);
}
