// Doble verificación del superadmin por WhatsApp.
// El código (6 números) vale 5 minutos y 5 intentos. Se guarda solo su huella (sha256), nunca el código.
import crypto from 'node:crypto';
import { q } from './db.js';
import { waConfigured } from './whatsapp.js';
import { HttpError } from './util.js';

const TTL_MIN = 5;
const MAX_TRIES = 5;
export const twofaOff = () => String(process.env.ADMIN_2FA || '').toLowerCase() === 'off';
const digits = (s) => String(s || '').replace(/\D/g, '');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const maskPhone = (p) => { const d = digits(p); return d.length > 4 ? `${'•'.repeat(Math.max(0, d.length - 4))}${d.slice(-4)}` : d; };

async function graph(payload) {
  const v = process.env.WHATSAPP_API_VERSION || 'v22.0';
  const res = await fetch(`https://graph.facebook.com/${v}/${process.env.WHATSAPP_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data?.error?.message || `HTTP ${res.status}`); e.code = data?.error?.code; throw e; }
  return data;
}

/** Envío del código. Primero como mensaje; si pasaron 24 h sin hablar, con la plantilla de autenticación
 *  "dobet_codigo" (categoría Autenticación en Meta, con botón Copiar código). Las pruebas lo reemplazan. */
export const sender = {
  async send(phone, code) {
    if (!waConfigured()) throw new Error('WhatsApp no está configurado en el servidor');
    const to = digits(phone);
    try {
      return await graph({ to, type: 'text', text: { body: `🔐 DObet: su código para entrar al panel es *${code}*. Vence en ${TTL_MIN} minutos. No lo comparta con nadie.` } });
    } catch (e) {
      if (e.code !== 131047) throw e;
      return graph({
        to, type: 'template',
        template: { name: process.env.WHATSAPP_OTP_TEMPLATE || 'dobet_codigo', language: { code: 'es' }, components: [
          { type: 'body', parameters: [{ type: 'text', text: code }] },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
        ] },
      });
    }
  },
};

/** Crea y manda un código. Devuelve el id del reto. */
export async function sendCode(adminId, purpose, phone) {
  const recent = (await q(
    `select count(*)::int as n from admin_login_codes where admin_id = $1 and created_at > now() - interval '10 minutes'`, [adminId],
  )).rows[0].n;
  if (recent >= 5) throw new HttpError(429, 'Demasiados códigos pedidos. Espere 10 minutos.');
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const id = crypto.randomUUID();
  await sender.send(phone, code);
  await q(
    `insert into admin_login_codes (id, admin_id, purpose, code_hash, phone, expires_at)
     values ($1,$2,$3,$4,$5, now() + make_interval(mins => $6))`, [id, adminId, purpose, sha(`${id}:${code}`), digits(phone), TTL_MIN],
  );
  return id;
}

/** Revisa el código. Devuelve la fila si está bien; si no, lanza un error claro. */
export async function checkCode(id, code, purpose) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw new HttpError(400, 'Pida un código nuevo');
  const fail = (m, status = 401) => new HttpError(status, m);
  // El intento se cuenta en la MISMA operación que lo permite: muchos intentos a la vez
  // no pueden pasar del límite (antes se leía y se sumaba por separado).
  const row = (await q(
    `update admin_login_codes set attempts = attempts + 1
      where id = $1 and purpose = $2 and used_at is null and attempts < $3 and expires_at > now()
      returning *`,
    [id, purpose, MAX_TRIES],
  )).rows[0];
  if (!row) {
    const old = (await q('select used_at, expires_at, attempts from admin_login_codes where id = $1 and purpose = $2', [id, purpose])).rows[0];
    if (!old || old.used_at) throw fail('Pida un código nuevo', 400);
    if (new Date(old.expires_at) < new Date()) throw fail('El código venció. Pida uno nuevo.', 400);
    throw fail('Demasiados intentos. Pida un código nuevo.', 429);
  }
  if (sha(`${id}:${digits(code)}`) !== row.code_hash) {
    throw fail(row.attempts >= MAX_TRIES ? 'Demasiados intentos. Pida un código nuevo.' : 'Código incorrecto');
  }
  // se usa una sola vez
  const used = (await q('update admin_login_codes set used_at = now() where id = $1 and used_at is null returning id', [id])).rows[0];
  if (!used) throw fail('Pida un código nuevo', 400);
  return row;
}
