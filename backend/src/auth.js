import jwt from 'jsonwebtoken';
import { q } from './db.js';
import { unauthorized, forbidden } from './util.js';

function secret() {
  const s = process.env.JWT_SECRET || '';
  if (s.length < 32) throw new Error('JWT_SECRET debe tener al menos 32 caracteres');
  return s;
}

export function sign(payload, expiresIn) {
  return jwt.sign(payload, secret(), { expiresIn, algorithm: 'HS256' });
}

function bearer(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) throw unauthorized('Falta la sesión');
  try {
    return jwt.verify(m[1], secret(), { algorithms: ['HS256'] });
  } catch {
    throw unauthorized('Sesión vencida o inválida');
  }
}

/** Sesión de terminal POS: se revalida contra la base de datos en cada petición. */
/** El token se emitió antes del último cambio de clave (con 1 s de margen por la resolución de iat). */
function issuedBefore(p, validAfter) {
  return !!validAfter && (p.iat || 0) * 1000 < new Date(validAfter).getTime() - 1000;
}

export async function requireTerminal(req, _res, next) {
  try {
    const p = bearer(req);
    if (p.typ !== 'terminal') throw unauthorized();
    const r = await q(
      `select t.*, b.code as banca_code, b.name as banca_name, b.group_id, b.daily_limit, b.max_play,
              b.header1, b.header2, b.address, b.phone, b.footer,
              b.active as banca_active, g.active as group_active, b.consortium_id, k.active as consortium_active, k.features_off,
              g.void_minutes, g.pay_days, g.pay_scope
         from terminals t
         join bancas b on b.id = t.banca_id
         join groups g on g.id = b.group_id
         join consortiums k on k.id = b.consortium_id
        where t.id = $1`,
      [p.sub],
    );
    const t = r.rows[0];
    if (!t || !t.active || !t.banca_active || !t.group_active || !t.consortium_active) throw forbidden('Terminal desactivada');
    // el superadministrador le apagó la opción Terminales POS al consorcio (ej. no ha pagado)
    if ((t.features_off || []).includes('terminales')) throw forbidden('Terminal desactivada por la oficina. Comuníquese con su consorcio.');
    if (!t.device_id || t.device_id !== p.did) throw forbidden('Terminal no enlazada a este dispositivo');
    // al cambiar la clave de la terminal, las sesiones abiertas antes dejan de servir
    if (issuedBefore(p, t.tokens_valid_after)) throw unauthorized('Sesión vencida: entre otra vez');
    req.terminal = t;
    next();
  } catch (e) { next(e); }
}

export async function requireCollector(req, _res, next) {
  try {
    const p = bearer(req);
    if (p.typ !== 'collector') throw unauthorized();
    const r = await q(
      `select c.*, k.active as consortium_active, k.features_off
         from collectors c join consortiums k on k.id = c.consortium_id where c.id = $1`,
      [p.sub],
    );
    const c = r.rows[0];
    if (!c || !c.active || !c.consortium_active) throw forbidden('Cobrador desactivado');
    if ((c.features_off || []).includes('cobrador')) throw forbidden('Cobrador desactivado por la oficina');
    if (issuedBefore(p, c.tokens_valid_after)) throw unauthorized('Sesión vencida: entre otra vez');
    req.collector = c;
    next();
  } catch (e) { next(e); }
}

export async function requireAdmin(req, _res, next) {
  try {
    const p = bearer(req);
    if (p.typ !== 'admin') throw unauthorized();
    const r = await q(
      `select a.id, a.username, a.consortium_id, a.is_super, a.tokens_valid_after, k.active as consortium_active
         from admin_users a join consortiums k on k.id = a.consortium_id where a.id = $1`,
      [p.sub],
    );
    const a = r.rows[0];
    if (!a) throw unauthorized();
    // al cambiar o reiniciar la clave, las sesiones abiertas antes dejan de servir
    if (a.tokens_valid_after && (p.iat || 0) * 1000 < new Date(a.tokens_valid_after).getTime() - 1000) throw unauthorized('Sesión vencida o inválida');
    // El superadministrador siempre puede entrar (para reactivar consorcios)
    if (!a.consortium_active && !a.is_super) throw forbidden('Consorcio desactivado');
    req.admin = a;
    req.cid = a.consortium_id;
    next();
  } catch (e) { next(e); }
}

/** Solo el superadministrador (dueño de la plataforma). */
export function requireSuper(req, _res, next) {
  if (!req.admin?.is_super) return next(forbidden('Solo el superadministrador puede hacer esto'));
  return next();
}

const MAX_FAILS = 8;          // intentos fallidos desde la MISMA dirección antes de bloquear esa dirección
const MAX_FAILS_ANY = 40;     // tope general de la cuenta (ataque repartido entre muchas direcciones)
const LOCK_MINUTES = 15;
const ipFails = new Map();    // "tabla:id:ip" -> { n, until }
export const clearLoginLocks = () => ipFails.clear(); // solo para pruebas

/**
 * Verifica credenciales con bloqueo temporal tras varios intentos fallidos.
 * El bloqueo es por (cuenta, dirección): así un desconocido no puede dejar fuera al dueño de la cuenta
 * escribiendo claves malas. Un tope más alto por cuenta frena los ataques repartidos.
 * `table` es una constante interna (nunca viene del usuario).
 */
export async function guardedLogin(table, row, checkFn, ip = '') {
  const now = Date.now();
  const key = row ? `${table}:${row.id}:${ip}` : '';
  if (ipFails.size > 5000) for (const [k, v] of ipFails) if (v.until < now && v.n < MAX_FAILS) ipFails.delete(k);
  const mine = key ? ipFails.get(key) : null;
  if ((mine && mine.until > now) || (row && row.locked_until && new Date(row.locked_until) > new Date())) {
    throw forbidden('Demasiados intentos. Espere unos minutos e intente de nuevo.');
  }
  const ok = row ? await checkFn() : false;
  if (!ok) {
    if (row) {
      const f = mine && mine.until > now - LOCK_MINUTES * 60000 ? mine : { n: 0, until: 0 };
      f.n += 1;
      if (f.n >= MAX_FAILS) { f.until = now + LOCK_MINUTES * 60000; f.n = 0; } else f.until = now - 1;
      ipFails.set(key, f);
      await q(
        `update ${table} set failed_attempts = failed_attempts + 1,
                locked_until = case when failed_attempts + 1 >= $2
                                    then now() + make_interval(mins => $3) else locked_until end
          where id = $1`,
        [row.id, MAX_FAILS_ANY, LOCK_MINUTES],
      );
    }
    throw unauthorized('Credenciales incorrectas');
  }
  if (key) ipFails.delete(key);
  await q(`update ${table} set failed_attempts = 0, locked_until = null where id = $1`, [row.id]);
}
