// API de EnLoteria (fuente principal de la pizarra automática).
// Consulta /api/v1/events/recent cada 30 s con ETag (casi siempre responde 304). Si estuvo caído más de 4 minutos,
// se pone al día con /api/v1/events?since=<cursor>. Los resultados NO se aprueban solos: quedan como sugerencia.
// El token va solo en Render (ENLOTERIA_TOKEN); nunca se guarda ni se muestra.
import { q, TZ } from './db.js';
import { getSettings } from './results-reader.js';
import { waNotifyPending } from './whatsapp.js';

const BASE = () => process.env.ENLOTERIA_URL || 'https://enloteria.com';
const STATE_KEY = 'enloteria_state';
const GAP_MS = 4 * 60 * 1000;

export const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const validNums = (n) => Array.isArray(n) && n.length === 3 && n.every((x) => /^\d{2}$/.test(String(x))) && new Set(n.map(String)).size === 3;

export async function getState() {
  const r = (await q('select value from app_settings where key = $1', [STATE_KEY])).rows[0];
  return r?.value || {};
}
async function setState(patch) {
  const next = { ...(await getState()), ...patch };
  await q(`insert into app_settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value`, [STATE_KEY, JSON.stringify(next)]);
  return next;
}
async function log(date, lotteryId, ok, message) {
  await q("insert into result_fetch_log (business_date, lottery_id, method, ok, message) values ($1,$2,'api',$3,$4)", [date, lotteryId, ok, String(message).slice(0, 500)]);
}

/** Busca la lotería nuestra que corresponde a la de EnLoteria (por "Nombre para buscar"; si hay varias, por la hora de cierre). */
async function findLottery(lot, closesAt) {
  const keys = [norm(lot?.name), norm(lot?.slug)].filter(Boolean);
  if (!keys.length) return { none: true };
  const rows = (await q(
    `select l.id, l.name, l.source_name,
            abs(extract(epoch from lottery_close_today(l, $1) - ((nullif($2,'')::timestamptz) at time zone $1)::time)) / 60 as diff_min
       from lotteries l where l.active and l.auto_prize`, [TZ, closesAt || '']).catch(() => ({ rows: [] }))).rows
    .filter((l) => keys.includes(norm(l.source_name || l.name)));   // sin "Nombre para buscar" se usa el nombre de la lotería
  if (rows.length === 1) return { lottery: rows[0] };
  if (!rows.length) return { none: true };
  const near = rows.filter((l) => l.diff_min != null && Number(l.diff_min) <= 5);
  return near.length === 1 ? { lottery: near[0] } : { ambiguous: rows.map((l) => l.name) };
}

const todayStr = async () => (await q('select (now() at time zone $1)::date::text as d', [TZ])).rows[0].d;

/** Procesa un evento de EnLoteria. Devuelve 'saved' | 'updated' | 'deleted' | 'ignored' | 'unmatched'. */
export async function handleEvent(evt, state = { unmatched: {} }) {
  if (!evt || evt.test || !String(evt.type || '').startsWith('drawing.')) return 'ignored';
  const lot = evt.data?.lottery; const dr = evt.data?.drawing || {};
  const nums = (dr.numbers || []).map(String);
  if (evt.type !== 'drawing.deleted' && nums.length !== 3) return 'ignored';   // solo quinielas de 3 números
  const date = String(dr.date || '').slice(0, 10);
  const today = await todayStr();
  if (date !== today) return 'ignored';   // solo los sorteos de hoy
  const m = await findLottery(lot, dr.closes_at);
  if (!m.lottery) {
    if (lot?.name) { state.unmatched = state.unmatched || {}; state.unmatched[lot.name] = { at: new Date().toISOString(), slug: lot.slug || '', ambiguous: m.ambiguous || null }; }
    return 'unmatched';
  }
  const L = m.lottery;
  const existing = (await q("select * from result_suggestions where business_date = $1 and lottery_id = $2 and method = 'api'", [date, L.id])).rows[0];
  if (evt.type === 'drawing.deleted') {
    if (existing?.status === 'pending') { await q('delete from result_suggestions where id = $1', [existing.id]); await log(date, L.id, true, 'EnLoteria eliminó el resultado; se quitó la sugerencia pendiente'); return 'deleted'; }
    if (existing) await log(date, L.id, false, 'EnLoteria eliminó un resultado que ya se aprobó: revise la pizarra');
    return 'deleted';
  }
  if (!validNums(nums)) {
    const msg = `EnLoteria mandó números no válidos: ${nums.join('-')}`;   // se anota una sola vez
    if (!(await q("select 1 from result_fetch_log where business_date = $1 and lottery_id = $2 and method = 'api' and message = $3 limit 1", [date, L.id, msg])).rowCount) await log(date, L.id, false, msg);
    return 'ignored';
  }
  const [b1, b2, b3] = nums;
  const url = lot?.url || null;
  if (existing) {
    if (existing.b1 === b1 && existing.b2 === b2 && existing.b3 === b3) return 'ignored';
    if (existing.status === 'pending') {
      await q('update result_suggestions set b1=$2, b2=$3, b3=$4, wa_sent_at=null, note=$5 where id=$1', [existing.id, b1, b2, b3, 'EnLoteria corrigió el resultado']);
      await log(date, L.id, true, `Corrección de EnLoteria: ${b1}-${b2}-${b3}`);
      return 'updated';
    }
    await log(date, L.id, false, `EnLoteria corrigió el resultado a ${b1}-${b2}-${b3} pero ya estaba aprobado: revise la pizarra`);
    return 'updated';
  }
  await q(`insert into result_suggestions (business_date, lottery_id, b1, b2, b3, method, agree, sources, source_url, note)
           values ($1,$2,$3,$4,$5,'api',null,'enloteria.com',$6,$7) on conflict do nothing`, [date, L.id, b1, b2, b3, url, `API EnLoteria (sorteo ${dr.id ?? ''})`.trim()]);
  await log(date, L.id, true, `${b1}-${b2}-${b3} (API EnLoteria)`);
  return 'saved';
}

async function call(path, token, etag, fetchFn) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetchFn(`${BASE()}${path}`, { signal: ctl.signal, headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(etag ? { 'if-none-match': etag } : {}) } });
    if (res.status === 304) return { status: 304 };
    if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j?.error?.message || j?.error || `HTTP ${res.status}`); }
    return { status: 200, etag: res.headers?.get?.('etag') || null, body: await res.json() };
  } finally { clearTimeout(t); }
}

/** Una consulta. opts: { fetchFn, notifyFn, now } */
export async function pollEnloteria(opts = {}) {
  const token = process.env.ENLOTERIA_TOKEN;
  if (!token) return { skipped: 'Falta ENLOTERIA_TOKEN' };
  const st0 = await getSettings();
  if (!st0.apiEnabled) return { skipped: 'Desactivada' };
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const now = opts.now || Date.now();
  let state = await getState();
  const counts = { saved: 0, updated: 0, deleted: 0, ignored: 0, unmatched: 0 };
  const run = async (events) => { for (const e of events || []) { try { counts[await handleEvent(e, state)]++; } catch (err) { console.error('EnLoteria evento:', err.message); } } };
  try {
    const gap = state.lastOkAt ? now - new Date(state.lastOkAt).getTime() : Infinity;
    if (gap > GAP_MS || opts.force) {
      // al conectar por primera vez o tras una caída: ponerse al día con el cursor (si hay)
      let cursor = opts.force ? null : (state.cursor || null);   // "Consultar ahora" revisa también lo ya publicado hoy
      for (let i = 0; i < 20; i++) {
        let r;
        try { r = await call(`/api/v1/events?limit=500${cursor ? `&since=${encodeURIComponent(cursor)}` : ''}`, token, null, fetchFn); } catch (e) { if (i === 0) break; throw e; }
        await run(r.body?.events);
        cursor = r.body?.next_cursor || cursor;
        if (!r.body?.has_more) break;
      }
      state.cursor = cursor;
    }
    const r = await call('/api/v1/events/recent', token, state.etag, fetchFn);
    if (r.status === 200) {
      await run(r.body?.events);
      state.etag = r.etag || null;
      if (r.body?.next_cursor) state.cursor = r.body.next_cursor;
    }
    state = { ...state, lastOkAt: new Date(now).toISOString(), lastError: null };
    if (counts.saved || counts.updated) state.lastEventAt = new Date(now).toISOString();
    const prune = Object.entries(state.unmatched || {}).sort((a, b) => String(b[1].at).localeCompare(String(a[1].at))).slice(0, 40);
    state.unmatched = Object.fromEntries(prune);
    await setState(state);
    if (counts.saved || counts.updated) await (opts.notifyFn || waNotifyPending)().catch((e) => console.error('WhatsApp:', e.message));
    return { ok: true, ...counts };
  } catch (e) {
    await setState({ ...state, lastError: String(e.message).slice(0, 200), lastErrorAt: new Date(now).toISOString() }).catch(() => {});
    return { error: e.message };
  }
}

/** "Probar ahora": pide el evento de prueba y dice si la conexión funciona (no guarda nada). */
export async function testEnloteria(fetchFn = globalThis.fetch) {
  const token = process.env.ENLOTERIA_TOKEN;
  if (!token) return { ok: false, message: 'Falta la variable ENLOTERIA_TOKEN en Render' };
  try {
    const r = await call('/api/v1/events/recent?test=1', token, null, fetchFn);
    const e = r.body?.events?.[0];
    return { ok: true, message: e ? `Conexión correcta. Evento de prueba: ${e.data?.lottery?.name || 'lotería'} ${(e.data?.drawing?.numbers || []).join('-')}` : 'Conexión correcta' };
  } catch (err) { return { ok: false, message: `No se pudo conectar: ${err.message}` }; }
}

let timer = null;
export function startEnloteriaWorker() {
  if (timer || process.env.AUTO_RESULTS === 'off' || !process.env.ENLOTERIA_TOKEN) return;
  const tick = () => pollEnloteria().catch((e) => console.error('EnLoteria:', e.message));
  timer = setInterval(tick, 30 * 1000);
  setTimeout(tick, 10000);
}
