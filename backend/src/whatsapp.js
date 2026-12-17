// WhatsApp (API oficial de Meta): avisa al superadministrador cada resultado encontrado
// y le deja Aprobar o Rechazar con botones dentro del chat.
// Variables en Render: WHATSAPP_TOKEN, WHATSAPP_PHONE_ID, WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET.
import crypto from 'node:crypto';
import { Router } from 'express';
import { q } from './db.js';
import { approveSuggestionAll, rejectSuggestion } from './results-approve.js';
import { askAssistant } from './assistant.js';
import { getSettings as getAutoSettings } from './results-reader.js';

export const WA_DEFAULTS = { enabled: false, to: '', template: 'dobet_resultado', lang: 'es' };
const digits = (s) => String(s || '').replace(/\D/g, '');

export async function waSettings() {
  const r = (await q("select value from app_settings where key = 'whatsapp'")).rows[0];
  return { ...WA_DEFAULTS, ...(r?.value || {}) };
}
export const waConfigured = () => !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID);

async function graph(payload, fetchFn = globalThis.fetch) {
  const v = process.env.WHATSAPP_API_VERSION || 'v22.0';
  const res = await fetchFn(`https://graph.facebook.com/${v}/${process.env.WHATSAPP_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data?.error?.message || `HTTP ${res.status}`); e.code = data?.error?.code; throw e; }
  return data;
}

// Meta distingue "Spanish" (es) de "Spanish (SPA)" (es_ES), (MEX) y (ARG): la plantilla solo existe en el idioma en que se creó.
// Si no está en el idioma pedido (error 132001), se prueban los otros españoles para que no importe cuál se eligió en Meta.
const ES_LANGS = ['es', 'es_ES', 'es_MX', 'es_AR', 'es_CO'];
export async function sendTemplate({ to, name, lang = 'es', components }, fetchFn) {
  const order = [lang, ...ES_LANGS.filter((x) => x !== lang)];
  let last;
  for (const code of order) {
    try {
      return await graph({ to, type: 'template', template: { name, language: { code }, components } }, fetchFn);
    } catch (e) {
      if (e.code !== 132001) throw e; // otro error: no es cuestión de idioma
      last = e;
    }
  }
  throw last;
}

export async function waText(to, text, fetchFn) {
  return graph({ to: digits(to), type: 'text', text: { body: text.slice(0, 4000) } }, fetchFn);
}

function describe(sg) {
  if (sg.method === 'ia') return `Sugerido por IA (${sg.sources})`;
  if (sg.agree === true) return 'Programa: 2 fuentes coinciden';
  if (sg.agree === false) return `Fuentes NO coinciden${sg.note ? ` (${sg.note})` : ''}`;
  return 'Programa: 1 fuente';
}

/** Manda una sugerencia con botones. Si pasaron más de 24 h sin hablar con el número, usa la plantilla aprobada. */
export async function waSendSuggestion(sg, lotteryName, fetchFn) {
  const st = await waSettings();
  const nums = `${sg.b1}-${sg.b2}-${sg.b3}`;
  const warn = sg.method === 'ia' || sg.agree === false ? '\n⚠️ Verifique antes de aprobar.' : '';
  const body = `🎯 *${lotteryName}*\nResultado: *${nums}*\n${describe(sg)}${warn}\n\nAl aprobar se calculan los premios en todos los consorcios.`;
  try {
    return await graph({
      to: digits(st.to), type: 'interactive',
      interactive: { type: 'button', body: { text: body }, action: { buttons: [
        { type: 'reply', reply: { id: `ap:${sg.id}`, title: 'Aprobar' } },
        { type: 'reply', reply: { id: `rj:${sg.id}`, title: 'Rechazar' } },
      ] } },
    }, fetchFn);
  } catch (e) {
    if (e.code !== 131047) throw e; // fuera de la ventana de 24 h → plantilla
    return sendTemplate({ to: digits(st.to), name: st.template, lang: st.lang, components: [
      { type: 'body', parameters: [{ type: 'text', text: lotteryName }, { type: 'text', text: nums }, { type: 'text', text: describe(sg) }] },
      { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: `ap:${sg.id}` }] },
      { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: `rj:${sg.id}` }] },
    ] }, fetchFn);
  }
}

/** Envía por WhatsApp las sugerencias nuevas que todavía no se han avisado. */
export async function waNotifyPending(fetchFn) {
  const st = await waSettings();
  if (!st.enabled || !st.to || !waConfigured()) return 0;
  const rows = (await q(
    `select s.*, l.name as lottery_name from result_suggestions s join lotteries l on l.id = s.lottery_id
      where s.status = 'pending' and s.wa_sent_at is null and s.business_date = (now() at time zone 'America/Santo_Domingo')::date
      order by s.id`,
  )).rows;
  let n = 0;
  for (const sg of rows) {
    try {
      await waSendSuggestion(sg, sg.lottery_name, fetchFn);
      await q('update result_suggestions set wa_sent_at = now() where id = $1', [sg.id]);
      n++;
    } catch (e) { console.error('WhatsApp:', e.message); }
  }
  return n;
}

/** Procesa lo que el superadministrador toca en WhatsApp. */
export async function waHandle(body, fetchFn, opts = {}) {
  const st = await waSettings();
  const out = [];
  // con WhatsApp apagado en el panel, nada de lo que llegue aprueba ni consulta
  if (!st.enabled || !st.to) return out;
  for (const entry of body?.entry || []) {
    for (const ch of entry.changes || []) {
      for (const m of ch.value?.messages || []) {
        if (digits(m.from) !== digits(st.to)) { out.push({ ignored: m.from }); continue; } // solo el número autorizado
        const id = m.interactive?.button_reply?.id || m.button?.payload || '';
        const mm = /^(ap|rj):(\d+)$/.exec(id);
        if (!mm) {
          // un mensaje de texto es una pregunta para el asistente de IA (solo consultas)
          const text = m.type === 'text' ? String(m.text?.body || '').trim() : '';
          if (!text) { await waText(st.to, 'Escríbame su pregunta o use los botones Aprobar / Rechazar.', fetchFn).catch(() => {}); continue; }
          const reply = await waAsk(st.to, text, fetchFn, opts);
          await waText(st.to, reply, fetchFn).catch(() => {});
          out.push({ asked: text });
          continue;
        }
        try {
          if (mm[1] === 'ap') {
            const r = await approveSuggestionAll(Number(mm[2]), 'whatsapp:superadmin');
            const lot = (await q('select name from lotteries where id = $1', [r.sg.lottery_id])).rows[0];
            await waText(st.to, `✅ ${lot?.name || r.sg.lottery_id} ${r.sg.b1}-${r.sg.b2}-${r.sg.b3} aprobado.\nConsorcios: ${r.done.length ? r.done.join(', ') : 'ninguno pendiente'}${r.failed.length ? `\n❌ No se pudo en: ${r.failed.join('; ')}` : ''}`, fetchFn).catch(() => {});
            out.push({ approved: Number(mm[2]) });
          } else {
            const sg = await rejectSuggestion(Number(mm[2]), 'whatsapp:superadmin');
            await waText(st.to, `🚫 Rechazado ${sg.b1}-${sg.b2}-${sg.b3}. Digítelo a mano en Premios.`, fetchFn).catch(() => {});
            out.push({ rejected: Number(mm[2]) });
          }
        } catch (e) {
          await waText(st.to, `⚠️ ${e.message}`, fetchFn).catch(() => {});
          out.push({ error: e.message });
        }
      }
    }
  }
  return out;
}

/** Pregunta del superadministrador por WhatsApp: guarda una conversación corta (2 horas) para dar contexto. */
async function waAsk(phone, text, fetchFn, opts) {
  const p = digits(phone);
  await q("delete from assistant_messages where phone = $1 and at < now() - interval '2 hours'", [p]);
  await q("insert into assistant_messages (phone, role, content) values ($1, 'user', $2)", [p, text.slice(0, 2000)]);
  const hist = (await q('select role, content from assistant_messages where phone = $1 order by id desc limit 10', [p])).rows.reverse();
  while (hist.length && hist[0].role !== 'user') hist.shift();
  let reply;
  try {
    const sup = (await q('select consortium_id from admin_users where is_super order by id limit 1')).rows[0];
    const { branchBalances } = await import('./routes/admin.js');
    const st = await getAutoSettings();
    reply = await (opts.askFn || askAssistant)(hist, { cid: sup?.consortium_id || 1, isSuper: true, branchBalances }, { model: st.aiModel });
  } catch (e) { reply = `⚠️ ${e.message}`; }
  await q("insert into assistant_messages (phone, role, content) values ($1, 'assistant', $2)", [p, reply.slice(0, 4000)]);
  return reply;
}

export function verifySignature(raw, header) {
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret || !header) return false;
  const exp = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
  const a = Buffer.from(exp); const b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Webhook de Meta: GET para verificar la URL, POST para los mensajes (firmados con la clave de la app). */
export function whatsappRouter() {
  const r = Router();
  r.get('/webhook', (req, res) => {
    const ok = req.query['hub.mode'] === 'subscribe' && process.env.WHATSAPP_VERIFY_TOKEN
      && req.query['hub.verify_token'] === process.env.WHATSAPP_VERIFY_TOKEN;
    if (!ok) return res.sendStatus(403);
    return res.status(200).send(String(req.query['hub.challenge'] || ''));
  });
  r.post('/webhook', async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    if (!verifySignature(raw, req.get('x-hub-signature-256'))) return res.sendStatus(401);
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return res.sendStatus(400); }
    res.sendStatus(200); // Meta pide responder rápido
    waHandle(body).catch((e) => console.error('WhatsApp webhook:', e.message));
  });
  return r;
}
