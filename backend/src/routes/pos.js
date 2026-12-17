import crypto from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { loginUserLimiter } from '../limits.js';
import { q, tx, businessDate, audit, TZ } from '../db.js';
import { sign, requireTerminal, guardedLogin } from '../auth.js';
import { sendRecharge } from '../recharge-provider.js';
import { deviceCode } from '../device-code.js';
import {
  h, bad, forbidden, notFound, str, isoDate, digits, num, playTypeOf, verify, randomDigits,
} from '../util.js';

const r = Router();
const TERMINALES_OFF = 'Terminal desactivada por la oficina. Comuníquese con su consorcio.';

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.POS_LOGIN_LIMIT) || 40, // intentos por IP cada 15 min
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos desde este dispositivo. Espere unos minutos.' },
});

// ---------------------------------------------------------------- login
r.post('/login', loginLimiter, loginUserLimiter, h(async (req, res) => {
  const cashier = str(req.body.cashier, 'usuario', { max: 60 }).toLowerCase();
  const password = str(req.body.password, 'clave', { max: 100 });
  const deviceId = str(req.body.deviceId, 'dispositivo', { min: 6, max: 100 });
  const pairCode = req.body.pairCode ? String(req.body.pairCode).trim().toUpperCase() : null;

  const row = (await q(
    `select t.*, b.active as banca_active, g.active as group_active, k.active as consortium_active, b.consortium_id, k.features_off
       from terminals t
       join bancas b on b.id = t.banca_id
       join groups g on g.id = b.group_id
       join consortiums k on k.id = b.consortium_id
      where lower(t.cashier) = $1`,
    [cashier],
  )).rows[0];

  await guardedLogin('terminals', row, () => verify(password, row.password_hash), req.ip);

  if (!row.active || !row.banca_active || !row.group_active || !row.consortium_active) throw forbidden('Terminal desactivada');
  if ((row.features_off || []).includes('terminales')) throw forbidden(TERMINALES_OFF);

  if (!row.device_id) {
    // Primer uso: la oficina tiene que haber autorizado el Código de Validación de ESTE teléfono.
    // (Las APK viejas todavía pueden enlazar con el código que generaba el administrador.)
    const code = deviceCode(deviceId);
    const okNew = row.device_auth && row.device_auth === code;
    const okOld = pairCode && row.pair_code && pairCode === row.pair_code;
    if (!okNew && !okOld) {
      throw forbidden(`Este teléfono no está autorizado para esta terminal. Envíe a la oficina su Código de Validación: ${code}`);
    }
    await q(
      'update terminals set device_id = $2, device_bound_at = now(), pair_code = null, device_auth = null where id = $1',
      [row.id, deviceId],
    );
    await audit(`terminal:${row.cashier}`, 'terminal.bind', { deviceId }, undefined, row.consortium_id);
  } else if (row.device_id !== deviceId) {
    throw forbidden('Esta terminal está enlazada a otro dispositivo. Pida al administrador que la desvincule.');
  }

  await q('update terminals set last_login = now(), last_ping = now() where id = $1', [row.id]);
  const hours = Number(process.env.TERMINAL_TOKEN_HOURS) || 16;
  res.json({ token: sign({ typ: 'terminal', sub: row.id, did: deviceId }, `${hours}h`) });
}));

// ---------------------------------------------------------------- actualización de la app
const updateLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Demasiados intentos. Espere unos minutos.' } });
export const APP_UPDATE_DEFAULTS = {
  code: '', version: '', minVersion: '',
  url: 'https://github.com/albertv2724-max/dobet_backend/releases/latest/download/DObet-POS.apk',
};
/** Botón Descargar de la app: con el código de actualización devuelve el enlace de la versión disponible. */
r.post('/app/update', updateLimiter, h(async (req, res) => {
  const st = { ...APP_UPDATE_DEFAULTS, ...((await q("select value from app_settings where key = 'app_update'")).rows[0]?.value || {}) };
  const code = String(req.body?.code || '').trim();
  if (!st.code) throw forbidden('La oficina todavía no ha puesto un código de actualización');
  if (!code || code !== st.code) throw forbidden('Código de actualización incorrecto');
  res.json({ url: st.url, version: st.version || null });
}));

/** Compara versiones tipo 1.0.50. Devuelve null si alguna no es un número de versión. */
export function cmpVersion(a, b) {
  const ok = (v) => /^\d+(\.\d+){0,3}$/.test(String(v || ''));
  if (!ok(a) || !ok(b)) return null;
  const pa = String(a).split('.').map(Number); const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
/** La app pregunta al abrir si su versión todavía se puede usar (actualización obligatoria). */
r.get('/app/check', h(async (req, res) => {
  const st = { ...APP_UPDATE_DEFAULTS, ...((await q("select value from app_settings where key = 'app_update'")).rows[0]?.value || {}) };
  const required = !!st.minVersion && cmpVersion(req.query.v, st.minVersion) === -1;
  res.json({ required, minVersion: st.minVersion || null, url: st.url });
}));

// ---------------------------------------------------------------- bootstrap
r.get('/bootstrap', requireTerminal, h(async (req, res) => {
  const t = req.terminal;
  const lots = (await q(
    `select l.id, l.name, l.abbr, l.product_unique, to_char(lottery_close_today(l, $1),'HH24:MI') as close_time,
            lottery_open_now(l, $1) as open
       from lotteries l
      where l.active and lottery_plays_today(l, $1)
      order by l.sort, lottery_close_today(l, $1)`,
    [TZ],
  )).rows;
  const k = (await q('select recharges_enabled from consortiums where id = $1', [t.consortium_id])).rows[0];
  res.json({
    serverTime: new Date().toISOString(),
    businessDate: await businessDate(),
    recharges: !!k?.recharges_enabled && !(t.features_off || []).includes('recargas'),
    featuresOff: t.features_off || [],
    terminal: {
      id: t.id, name: t.name, terminalNo: t.terminal_no, cashier: t.cashier,
      printerType: t.printer_type,
      perms: { void: t.perms?.void !== false, pay: t.perms?.pay !== false },
      allowDup: allowsDup(t),
    },
    banca: {
      code: t.banca_code, name: t.banca_name, header1: t.header1, header2: t.header2,
      address: t.address, phone: t.phone, footer: t.footer, maxPlay: t.max_play,
    },
    lotteries: lots.map((l) => ({
      id: l.id, name: l.name, abbr: l.abbr, closeTime: l.close_time, open: l.open, onlyType: l.product_unique,
    })),
  });
}));

// Opciones que el superadministrador le apagó al consorcio: la POS tampoco las puede usar
const feat = (key) => (req, _res, next) => {
  if ((req.terminal.features_off || []).includes(key)) return next(forbidden('Esta opción no está activa para su consorcio'));
  next();
};

// ---------------------------------------------------------------- recargas
const R_STATUS = { pending: 'Pendiente', done: 'Aplicada', failed: 'Fallida', void: 'Anulada' };
const rechargeOut = (x) => ({ id: Number(x.id), operator: x.operator, phone: x.phone, amount: Number(x.amount), status: x.status,
  statusLabel: R_STATUS[x.status], printedAt: x.printed_at, ref: x.provider_ref || null });

r.get('/recharges/operators', requireTerminal, feat('recargas'), h(async (req, res) => {
  const k = (await q('select recharges_enabled from consortiums where id = $1', [req.terminal.consortium_id])).rows[0];
  const ops = k?.recharges_enabled
    ? (await q('select id, name, min_amount, max_amount from recharge_operators where consortium_id = $1 and active order by name', [req.terminal.consortium_id])).rows
    : [];
  res.json({ enabled: !!k?.recharges_enabled, operators: ops.map((o) => ({ id: o.id, name: o.name, min: Number(o.min_amount), max: Number(o.max_amount) })) });
}));

r.post('/recharges', requireTerminal, feat('recargas'), h(async (req, res) => {
  const t = req.terminal;
  const k = (await q('select recharges_enabled, recharge_provider from consortiums where id = $1', [t.consortium_id])).rows[0];
  if (!k?.recharges_enabled) throw bad('Las recargas no están activadas');
  const op = (await q('select * from recharge_operators where id = $1 and consortium_id = $2 and active', [Number(req.body.operatorId), t.consortium_id])).rows[0];
  if (!op) throw bad('Seleccione la compañía');
  const phone = String(req.body.phone || '').replace(/\D/g, '');
  if (!/^(809|829|849)\d{7}$/.test(phone)) throw bad('Número de teléfono inválido (809, 829 o 849 y 7 dígitos)');
  const amount = num(req.body.amount, 'monto', { min: Number(op.min_amount), max: Number(op.max_amount) });
  const clientRef = req.body.clientRef ? String(req.body.clientRef).slice(0, 64) : null;
  if (clientRef) {
    const dup = (await q(
      `select r.*, o.name as operator, to_char(r.created_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as printed_at
         from recharges r join recharge_operators o on o.id = r.operator_id where r.terminal_id = $1 and r.client_ref = $2`, [t.id, clientRef],
    )).rows[0];
    if (dup) return res.status(201).json({ recharge: rechargeOut(dup) });
  }
  const commission = Math.round(amount * Number(op.commission_pct)) / 100;
  const row = (await q(
    `insert into recharges (consortium_id, banca_id, terminal_id, operator_id, business_date, phone, amount, commission, provider, client_ref)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [t.consortium_id, t.banca_id, t.id, op.id, await businessDate(), phone, amount, commission, k.recharge_provider, clientRef],
  )).rows[0];
  const sent = await sendRecharge(k.recharge_provider, { id: row.id, operator: op.name, phone, amount });
  const upd = (await q(
    `update recharges set status = $2, provider_ref = $3, note = $4, updated_at = now() where id = $1
     returning *, to_char(created_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as printed_at`,
    [row.id, sent.status, sent.ref, sent.note || null],
  )).rows[0];
  await audit(`terminal:${t.cashier}`, 'recharge.create', { id: row.id, amount, operator: op.name }, undefined, t.consortium_id);
  res.status(201).json({ recharge: rechargeOut({ ...upd, operator: op.name }) });
}));

r.get('/recharges', requireTerminal, feat('recargas'), h(async (req, res) => {
  const rows = (await q(
    `select r.*, o.name as operator, to_char(r.created_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as printed_at
       from recharges r join recharge_operators o on o.id = r.operator_id
      where r.terminal_id = $1 and r.business_date = $2 order by r.id desc limit 200`,
    [req.terminal.id, await businessDate()],
  )).rows;
  res.json({ recharges: rows.map(rechargeOut) });
}));

r.post('/ping', requireTerminal, h(async (req, res) => {
  await q('update terminals set last_ping = now() where id = $1', [req.terminal.id]);
  res.json({ ok: true, serverTime: new Date().toISOString() });
}));

// ---------------------------------------------------------------- tickets
const TICKET_SELECT = `
  select t.serial, t.ticket_no as "ticketNo", t.status, t.total, t.prize_total as "prizeTotal", t.business_date as "businessDate",
         to_char(t.created_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as "printedAt",
         (select coalesce(bool_and(p.settled), false) from ticket_plays p where p.ticket_id = t.id) as "allSettled",
         (select json_agg(json_build_object(
                   'lotteryId', l.id, 'lottery', case when l2.id is null then l.name else l.name || ' + ' || l2.name end,
                   'lottery2Id', l2.id, 'number', p.number,
                   'type', p.play_type, 'amount', p.amount, 'prize', p.prize, 'settled', p.settled
                 ) order by p.id)
            from ticket_plays p join lotteries l on l.id = p.lottery_id left join lotteries l2 on l2.id = p.lottery2_id
           where p.ticket_id = t.id) as plays
    from tickets t`;

// ---------------------------------------------------------------- límites por número
const TYPE_LABEL = { quiniela: 'quiniela', pale: 'palé', tripleta: 'tripleta', super_pale: 'super palé' };

/** Pago del Super Palé de la banca: registro de Pagos de la banca o del grupo, por lotería. */
async function superPalePays(c, bancaId) {
  const rows = (await c.query(
    `select v.lottery_id, v.v1 from bancas b join groups g on g.id = b.group_id
       join payout_values v on v.profile_id = coalesce(b.payout_profile_id, g.payout_profile_id) and v.play_type = 'super_pale'
      where b.id = $1 and v.v1 > 0`, [bancaId],
  )).rows;
  return new Map(rows.map((r) => [r.lottery_id, Number(r.v1)]));
}
/** Si las dos loterías tienen pago, se usa el menor; si solo una, ese. */
function spPayOf(pays, a, b) {
  const v = [pays.get(a), pays.get(b)].filter((x) => x > 0);
  return v.length ? Math.min(...v) : 0;
}
/** Palé y tripleta valen igual en cualquier orden (12-34 = 34-12). */
const normNumber = (n) => (n.length <= 2 ? n : n.match(/../g).sort().join(''));
const showNumber = (n) => n.match(/../g).join('-');
const cap = (x) => x.charAt(0).toUpperCase() + x.slice(1);

/**
 * Límites de venta por número.
 *  "Límite a utilizar" (cuál registro): el de la banca; si no tiene, el del grupo; si no, el del consorcio.
 *  "Límite por Banca" (cómo se cuenta):
 *     Aplicar     → cada banca tiene su tope aparte;
 *     No aplicar  → el tope se comparte entre todas las bancas del grupo
 *                   (o del consorcio, si el registro viene del consorcio);
 *     Utilizar el del grupo → lo que diga el grupo.
 * Lo ya vendido del mismo número + lo nuevo no puede pasar el límite de ese día.
 */
async function checkNumberLimits(c, t, date, plays, lotById, lock = true) {
  const prof = (await c.query(
    `select b.limit_profile_id as bp, g.limit_profile_id as gp, k.limit_profile_id as kp,
            b.config->>'limitBanca' as b_mode, g.config->>'limitBanca' as g_mode,
            b.group_id, b.consortium_id, extract(dow from $2::date)::int as dow
       from bancas b join groups g on g.id = b.group_id join consortiums k on k.id = b.consortium_id
      where b.id = $1`,
    [t.banca_id, date],
  )).rows[0];
  prof.id = prof.bp || prof.gp || prof.kp;
  if (!prof.id) return;
  const perBanca = prof.b_mode === 'Aplicar' || (prof.b_mode !== 'No aplicar' && prof.g_mode === 'Aplicar');
  const scope = perBanca ? 'banca' : (prof.bp || prof.gp) ? 'group' : 'consortium';
  // el Super Palé cuenta para el tope de sus dos loterías
  plays = plays.flatMap((p) => (p.lottery2Id ? [p, { ...p, lotteryId: p.lottery2Id }] : [p]));
  const lotIds = [...new Set(plays.map((p) => p.lotteryId))];
  const limits = (await c.query(
    `select lottery_id, play_type, amount from limit_values
      where profile_id = $1 and dow = $2 and lottery_id = any($3::text[]) and amount > 0`,
    [prof.id, prof.dow, lotIds],
  )).rows;
  if (!limits.length) return;
  const limitOf = new Map(limits.map((l) => [`${l.lottery_id}|${l.play_type}`, Number(l.amount)]));

  // Lo nuevo de este ticket, agrupado por lotería + tipo + número
  const want = new Map();
  for (const p of plays) {
    if (!limitOf.has(`${p.lotteryId}|${p.type}`)) continue;
    const k = `${p.lotteryId}|${p.type}|${normNumber(p.number)}`;
    want.set(k, { ...p, add: (want.get(k)?.add || 0) + p.amount });
  }
  if (!want.size) return;

  // Tope compartido: se bloquea el grupo o el consorcio para que dos bancas no pasen el límite a la vez
  // (la banca ya está bloqueada; el orden banca → grupo/consorcio es siempre el mismo).
  let where;
  let scopeId;
  if (scope === 'banca') { where = 'tk.banca_id = $1'; scopeId = t.banca_id; }
  if (scope === 'group') {
    if (lock) await c.query('select 1 from groups where id = $1 for update', [prof.group_id]);
    where = 'bb.group_id = $1'; scopeId = prof.group_id;
  }
  if (scope === 'consortium') {
    if (lock) await c.query('select 1 from consortiums where id = $1 for update', [prof.consortium_id]);
    where = 'bb.consortium_id = $1'; scopeId = prof.consortium_id;
  }

  // Lo ya vendido hoy en la banca, el grupo o el consorcio
  const sold = new Map();
  const rows = (await c.query(
    `select x.lottery_id, x.play_type, x.number, sum(x.amount) as s
       from (select p.ticket_id, p.lottery_id, p.play_type, p.number, p.amount from ticket_plays p
             union all
             select p.ticket_id, p.lottery2_id, p.play_type, p.number, p.amount from ticket_plays p where p.lottery2_id is not null) x
       join tickets tk on tk.id = x.ticket_id join bancas bb on bb.id = tk.banca_id
      where ${where} and tk.business_date = $2 and tk.status <> 'void' and x.lottery_id = any($3::text[])
      group by 1, 2, 3`,
    [scopeId, date, lotIds],
  )).rows;
  for (const r of rows) {
    const k = `${r.lottery_id}|${r.play_type}|${normNumber(r.number)}`;
    sold.set(k, (sold.get(k) || 0) + Number(r.s));
  }

  for (const [k, p] of want) {
    const limit = limitOf.get(`${p.lotteryId}|${p.type}`);
    const used = sold.get(k) || 0;
    if (used + p.add > limit + 1e-9) {
      const left = Math.max(0, Math.round((limit - used) * 100) / 100);
      const name = lotById.get(p.lotteryId)?.name || p.lotteryId;
      const pesos = Number.isInteger(left) ? String(left) : left.toFixed(2);
      const e = bad(`${cap(TYPE_LABEL[p.type])} ${showNumber(p.number)} · ${name}: ${pesos} pesos disponibles`);
      e.available = left;
      throw e;
    }
  }
}

/**
 * Una banca solo vende si tiene Pagos y Límites asignados (en la banca o en su grupo;
 * el límite también puede venir del consorcio). Se puede apagar con REQUIRE_PROFILES=off.
 */
async function requireProfiles(c, t) {
  if (process.env.REQUIRE_PROFILES === 'off') return;
  const r = (await c.query(
    `select coalesce(b.payout_profile_id, g.payout_profile_id) as pay,
            coalesce(b.limit_profile_id, g.limit_profile_id, k.limit_profile_id) as lim
       from bancas b join groups g on g.id = b.group_id join consortiums k on k.id = b.consortium_id
      where b.id = $1`, [t.banca_id],
  )).rows[0];
  const falta = [!r?.pay && 'Pagos', !r?.lim && 'Límites'].filter(Boolean);
  if (falta.length) throw bad(`Esta banca no tiene ${falta.join(' ni ')} asignados: no puede vender. Asígnelos en el panel (Lotería → ${falta.join(' / ')} → Asignar).`);
}

/** Convierte y valida las jugadas que manda el POS. */
// Parámetros de la terminal → "Permitir Jugadas Duplicadas": solo con "Si" se acepta el mismo número dos veces en la misma lotería.
const allowsDup = (t) => t?.config?.jugDup === 'Si';
function parsePlays(list, allowDup = false) {
  const seen = new Set();
  return list.map((p) => {
    const sp = p.type === 'super_pale';
    const number = digits(p.number, 'número', sp ? [4] : [2, 4, 6]);
    const parts = number.match(/../g);
    if (new Set(parts).size !== parts.length) throw bad(`Jugada inválida: números repetidos (${number})`);
    const out = {
      lotteryId: str(p.lotteryId, 'lotería', { max: 40 }),
      number,
      type: sp ? 'super_pale' : playTypeOf(number),
      amount: Math.round(num(p.amount, 'monto', { min: 1, max: 1_000_000 }) * 100) / 100,
      lottery2Id: null,
    };
    if (sp) {
      // Super Palé: siempre en exactamente dos loterías distintas
      out.lottery2Id = str(p.lottery2Id, 'segunda lotería', { max: 40 });
      if (out.lottery2Id === out.lotteryId) throw bad('El Super Palé necesita dos loterías distintas');
    }
    // No se aceptan jugadas repetidas: el mismo número en la misma lotería (o el mismo Super Palé) solo una vez por ticket
    const key = `${out.lotteryId}|${out.lottery2Id || ''}|${out.number}`;
    if (!allowDup) {
      if (seen.has(key)) throw bad(`Jugada repetida: ${out.number}`);
      seen.add(key);
    }
    return out;
  });
}

/**
 * Revisa que se puedan vender: loterías abiertas, producto único, pago del Super Palé, monto máximo,
 * límites por número y límite diario. Con lock=false solo consulta (lo usa el POS al anotar la jugada).
 */
async function validatePlays(c, t, plays, lock) {
  await requireProfiles(c, t);
  const lotIds = [...new Set(plays.flatMap((p) => (p.lottery2Id ? [p.lotteryId, p.lottery2Id] : [p.lotteryId])))];
  const lots = (await c.query(
    `select l.id, l.name, l.product_unique, lottery_open_now(l, $2) as open
       from lotteries l where l.id = any($1::text[])`,
    [lotIds, TZ],
  )).rows;
  const byId = new Map(lots.map((l) => [l.id, l]));
  for (const id of lotIds) {
    const l = byId.get(id);
    if (!l) throw bad('Lotería no válida');
    if (!l.open) throw bad(`Lotería cerrada: ${l.name}`);
  }
  // Lotería de producto único: solo acepta ese tipo de jugada
  const TYPE_NAME = { quiniela: 'quiniela', pale: 'palé', tripleta: 'tripleta' };
  for (const p of plays) {
    for (const lid of p.lottery2Id ? [p.lotteryId, p.lottery2Id] : [p.lotteryId]) {
      const l = byId.get(lid);
      // el Super Palé es un palé: entra donde se acepta palé
      const kind = p.type === 'super_pale' ? 'pale' : p.type;
      if (l.product_unique && kind !== l.product_unique) {
        throw bad(`${l.name} solo acepta ${TYPE_NAME[l.product_unique]}`);
      }
    }
  }
  // el Super Palé necesita su pago configurado (Pagos → Super Palé) para las dos loterías
  if (plays.some((p) => p.type === 'super_pale')) {
    const pays = await superPalePays(c, t.banca_id);
    for (const p of plays.filter((x) => x.type === 'super_pale')) {
      if (!spPayOf(pays, p.lotteryId, p.lottery2Id)) {
        throw bad(`Super Palé ${byId.get(p.lotteryId).name} + ${byId.get(p.lottery2Id).name}: no tiene pago configurado (Pagos → Super Palé)`);
      }
    }
  }

  const total = Math.round(plays.reduce((s, p) => s + p.amount, 0) * 100) / 100;
  if (t.max_play > 0 && plays.some((p) => p.amount > t.max_play)) {
    throw bad(`El monto máximo por jugada es ${t.max_play}`);
  }

  const date = await businessDate(c);
  await checkNumberLimits(c, t, date, plays, byId, lock);
  if (t.daily_limit > 0) {
    const used = (await c.query(
      `select coalesce(sum(total),0) as s from tickets
        where banca_id = $1 and business_date = $2 and status <> 'void'`,
      [t.banca_id, date],
    )).rows[0].s;
    if (used + total > t.daily_limit) throw bad('Se excede el límite de venta diario de la banca');
  }
  return { byId, total, date };
}

// Jugadas por ticket (cada número en cada lotería cuenta una). Antes 60, luego 400: las combinaciones GP/GT de muchas quinielas necesitan miles.
const MAX_PLAYS = Number(process.env.MAX_PLAYS_PER_TICKET) || 5000;

/** El POS pregunta al anotar una jugada: ¿la lotería está abierta y queda tope para ese número? */
r.post('/tickets/check', requireTerminal, h(async (req, res) => {
  const list = (req.body || {}).plays;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_PLAYS) throw bad(`El ticket debe tener entre 1 y ${MAX_PLAYS} jugadas`);
  const plays = parsePlays(list, allowsDup(req.terminal));
  await tx((c) => validatePlays(c, req.terminal, plays, false));
  res.json({ ok: true });
}));

r.post('/tickets', requireTerminal, h(async (req, res) => {
  const t = req.terminal;
  const body = req.body || {};
  const clientRef = body.clientRef ? str(body.clientRef, 'clientRef', { max: 64 }) : null;
  if (!Array.isArray(body.plays) || body.plays.length < 1 || body.plays.length > MAX_PLAYS) {
    throw bad(`El ticket debe tener entre 1 y ${MAX_PLAYS} jugadas`);
  }

  const plays = parsePlays(body.plays, allowsDup(req.terminal));

  // Número de ticket (desde 1000, uno solo para el consorcio). Se pide ANTES de la transacción y se confirma al instante:
  // así la fila del contador no queda bloqueada durante toda la venta y las bancas del consorcio venden en paralelo.
  // Costo: si la venta se rechaza (lotería cerrada, límite) o es un reintento, ese número queda sin usar (salto).
  const ticketNo = (await q(
    `insert into ticket_counters (consortium_id, last_no) values ($1, 1000)
     on conflict (consortium_id) do update set last_no = ticket_counters.last_no + 1 returning last_no`,
    [t.consortium_id],
  )).rows[0].last_no;

  const result = await tx(async (c) => {
    if (clientRef) {
      const dup = (await c.query(
        `${TICKET_SELECT} where t.terminal_id = $1 and t.client_ref = $2`, [t.id, clientRef],
      )).rows[0];
      if (dup) {
        // el mismo teléfono reintentó la venta: se le devuelve el serial para que pueda imprimir el original
        const pc = (await c.query('select pay_code from tickets where serial = $1', [dup.serial])).rows[0]?.pay_code;
        return { ...dup, payCode: pc ? fmtPayCode(pc) : null, duplicate: true };
      }
    }

    // Serializa las ventas de la banca para controlar el límite diario sin condiciones de carrera
    await c.query('select 1 from bancas where id = $1 for update', [t.banca_id]);

    const { total, date } = await validatePlays(c, t, plays, true);

    const seq = (await c.query("select nextval('ticket_seq') as n")).rows[0].n;
    const serial = `${t.banca_code}${String(seq).padStart(7, '0')}-${randomDigits(4)}`;
    // serial secreto para pagar/anular
    const payCode = newPayCode();

    const ins = (await c.query(
      `insert into tickets (serial, business_date, terminal_id, banca_id, total, client_ref, ticket_no, pay_code)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [serial, date, t.id, t.banca_id, total, clientRef, ticketNo, payCode],
    )).rows[0];

    await c.query(
      `insert into ticket_plays (ticket_id, lottery_id, number, play_type, amount, lottery2_id)
       select $1, x.l, x.n, x.t, x.a, x.l2
         from unnest($2::text[], $3::text[], $4::text[], $5::numeric[], $6::text[]) as x(l, n, t, a, l2)`,
      [ins.id, plays.map((p) => p.lotteryId), plays.map((p) => p.number), plays.map((p) => p.type), plays.map((p) => p.amount),
        plays.map((p) => p.lottery2Id)],
    );

    return { ...(await c.query(`${TICKET_SELECT} where t.id = $1`, [ins.id])).rows[0], payCode: fmtPayCode(payCode) };
  });

  res.status(result.duplicate ? 200 : 201).json({ ticket: result });
}));

r.get('/tickets', requireTerminal, h(async (req, res) => {
  const date = req.query.date ? isoDate(req.query.date) : await businessDate();
  const rows = (await q(
    `${TICKET_SELECT} where t.terminal_id = $1 and t.business_date = $2 order by t.id desc limit 300`,
    [req.terminal.id, date],
  )).rows;
  res.json({ date, tickets: rows });
}));

// Serial del ticket: 6 números + 3 letras (sin I ni O para no confundir con 1 y 0)
const PAY_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function newPayCode() {
  const b = crypto.randomBytes(9);
  let s = '';
  for (let i = 0; i < 6; i++) s += String(b[i] % 10);
  for (let i = 6; i < 9; i++) s += PAY_LETTERS[b[i] % PAY_LETTERS.length];
  return s;
}
const fmtPayCode = (c) => `${c.slice(0, 6)}-${c.slice(6)}`;
const normPayCode = (v) => String(v || '').toUpperCase().replace(/[^0-9A-Z]/g, '');

// 5 intentos malos de ticket/serial bloquean esa terminal 15 minutos
const PAY_FAILS = new Map();
function payGuard(tid) {
  const f = PAY_FAILS.get(tid);
  if (f && f.until > Date.now()) throw forbidden('Demasiados intentos. Espere 15 minutos.');
}
function payFail(tid) {
  const f = PAY_FAILS.get(tid) || { n: 0, until: 0 };
  f.n += 1;
  if (f.n >= 5) { f.until = Date.now() + 15 * 60 * 1000; f.n = 0; }
  PAY_FAILS.set(tid, f);
}
/** Para pagar o anular: el ticket nuevo exige su serial; los viejos (sin serial) siguen como antes. */
function checkPayCode(t, tk, given) {
  if (!tk.pay_code) return;
  payGuard(t.id);
  if (normPayCode(given) !== tk.pay_code) { payFail(t.id); throw forbidden('Serial incorrecto'); }
  PAY_FAILS.delete(t.id);
}

async function findScopedTicket(c, terminal, serial, lock = false) {
  const row = (await c.query(
    `select t.id, t.status, t.prize_total, t.business_date, t.created_at, t.banca_id, t.total, b.group_id, t.pay_code
       from tickets t join bancas b on b.id = t.banca_id
      where t.serial = $1 ${lock ? 'for update of t' : ''}`,
    [serial],
  )).rows[0];
  if (!row) throw notFound('Ticket no encontrado');
  const sameScope = terminal.pay_scope === 'banca'
    ? row.banca_id === terminal.banca_id
    : row.group_id === terminal.group_id;
  if (!sameScope) throw notFound('Ticket no encontrado');
  return row;
}

// Pagar / Anular: buscar por número de ticket + serial (o el texto del QR: DOBET:1048:482915KXT)
r.post('/tickets/find', requireTerminal, h(async (req, res) => {
  const t = req.terminal;
  let no = req.body.ticketNo; let code = req.body.payCode;
  const qr = String(req.body.qr || '').trim().toUpperCase().match(/^DOBET:(\d{1,12}):([0-9A-Z-]{9,10})$/);
  if (qr) { no = qr[1]; code = qr[2]; }
  const ticketNo = Number(String(no || '').replace(/\D/g, ''));
  if (!Number.isInteger(ticketNo) || ticketNo < 1000) throw bad('Escriba el número del ticket');
  if (normPayCode(code).length !== 9) throw bad('Escriba el serial (6 números y 3 letras)');
  payGuard(t.id);
  const row = (await q(
    `select t.serial, t.pay_code from tickets t join bancas b on b.id = t.banca_id
      where t.ticket_no = $1 and b.consortium_id = $2`, [ticketNo, t.consortium_id],
  )).rows[0];
  if (!row || row.pay_code !== normPayCode(code)) { payFail(t.id); throw forbidden('Ticket o serial incorrecto'); }
  PAY_FAILS.delete(t.id);
  await findScopedTicket({ query: q }, t, row.serial);
  const ticket = (await q(`${TICKET_SELECT} where t.serial = $1`, [row.serial])).rows[0];
  res.json({ ticket: { ...ticket, payCode: fmtPayCode(row.pay_code) } });
}));

r.get('/tickets/:serial', requireTerminal, h(async (req, res) => {
  let serial = str(req.params.serial, 'ticket', { max: 40 });
  if (/^\d{4,12}$/.test(serial)) {
    // buscar por número de ticket (1048)
    const r0 = (await q(`select t.serial from tickets t join bancas b on b.id = t.banca_id where t.ticket_no = $1 and b.consortium_id = $2`,
      [Number(serial), req.terminal.consortium_id])).rows[0];
    if (!r0) throw notFound('Ticket no encontrado');
    serial = r0.serial;
  }
  await findScopedTicket({ query: q }, req.terminal, serial);
  const row = (await q(`${TICKET_SELECT} where t.serial = $1`, [serial])).rows[0];
  res.json({ ticket: row });
}));

r.post('/tickets/:serial/void', requireTerminal, h(async (req, res) => {
  const t = req.terminal;
  if (t.perms?.void === false) throw forbidden('Esta terminal no puede anular tickets');
  const serial = str(req.params.serial, 'ticket', { max: 40 });

  await tx(async (c) => {
    const tk = await findScopedTicket(c, t, serial, true);
    checkPayCode(t, tk, req.body.payCode);
    if (tk.banca_id !== t.banca_id) throw forbidden('Solo puede anular tickets de su banca');
    if (tk.status !== 'valid') throw bad(`El ticket está ${tk.status === 'paid' ? 'pagado' : 'anulado'}`);

    const within = (await c.query(
      `select (now() <= $1::timestamptz + make_interval(mins => $2)) as ok`,
      [tk.created_at, t.void_minutes],
    )).rows[0].ok;
    if (!within) throw bad(`Solo se puede anular dentro de ${t.void_minutes} minutos`);

    // Solo se anula mientras TODAS las loterías del ticket (también la segunda de un Súper Palé)
    // siguen abiertas: después del cierre el sorteo puede ser público aunque no esté publicado aquí.
    if (String(tk.business_date).slice(0, 10) !== String(await businessDate()).slice(0, 10)) {
      throw bad('No se puede anular: el ticket es de otro día');
    }
    const closed = (await c.query(
      `select l.name from ticket_plays p
         join lotteries l on l.id = p.lottery_id or l.id = p.lottery2_id
        where p.ticket_id = $1 and not lottery_open_now(l, $2) limit 1`,
      [tk.id, TZ],
    )).rows[0];
    if (closed) throw bad(`No se puede anular: ${closed.name} ya cerró`);
    const published = (await c.query(
      `select 1 from ticket_plays p
         join daily_results d on (d.lottery_id = p.lottery_id or d.lottery_id = p.lottery2_id)
                             and d.business_date = $2 and d.consortium_id = $3
        where p.ticket_id = $1 and d.b1 is not null and d.b2 is not null and d.b3 is not null limit 1`,
      [tk.id, tk.business_date, t.consortium_id],
    )).rows[0];
    if (published) throw bad('No se puede anular: ya hay resultados publicados');

    await c.query("update tickets set status = 'void', voided_at = now() where id = $1", [tk.id]);
    await audit(`terminal:${t.cashier}`, 'ticket.void', { serial }, c, t.consortium_id);
  });
  res.json({ ok: true });
}));

r.post('/tickets/:serial/pay', requireTerminal, h(async (req, res) => {
  const t = req.terminal;
  if (t.perms?.pay === false) throw forbidden('Esta terminal no puede pagar tickets');
  const serial = str(req.params.serial, 'ticket', { max: 40 });

  const out = await tx(async (c) => {
    const tk = await findScopedTicket(c, t, serial, true);
    checkPayCode(t, tk, req.body.payCode);
    if (tk.status === 'void') throw bad('El ticket está anulado');
    if (tk.status === 'paid') throw bad('El ticket ya fue pagado');

    const pending = (await c.query(
      'select 1 from ticket_plays where ticket_id = $1 and settled = false limit 1', [tk.id],
    )).rows[0];
    if (pending) throw bad('El ticket tiene loterías sin resultados todavía');
    if (!(tk.prize_total > 0)) throw bad('El ticket no tiene premio');

    if (t.pay_days > 0) {
      const ok = (await c.query(
        `select ($1::date + $2::int) >= (now() at time zone $3)::date as ok`,
        [tk.business_date, t.pay_days, TZ],
      )).rows[0].ok;
      if (!ok) throw bad(`El ticket venció (${t.pay_days} días para cobrar)`);
    }

    await c.query(
      "update tickets set status = 'paid', paid_at = now(), paid_terminal = $2 where id = $1",
      [tk.id, t.id],
    );
    await audit(`terminal:${t.cashier}`, 'ticket.pay', { serial, amount: tk.prize_total }, c, t.consortium_id);
    return tk.prize_total;
  });
  res.json({ ok: true, paid: out });
}));

// ---------------------------------------------------------------- resultados y resumen
r.get('/results', requireTerminal, h(async (req, res) => {
  const date = req.query.date ? isoDate(req.query.date) : await businessDate();
  const rows = (await q(
    `select l.id, l.name, to_char(l.close_time,'HH24:MI') as "closeTime", d.b1, d.b2, d.b3
       from lotteries l
       left join daily_results d on d.lottery_id = l.id and d.business_date = $1 and d.consortium_id = $2
      order by l.sort, l.close_time`,
    [date, req.terminal.consortium_id],
  )).rows;
  res.json({ date, results: rows });
}));

// Resumen del POS (lo que vendió esta terminal) con rango de fechas.
//  Resumen final: Ventas, Premios, Comisión, Balance (= ventas − comisión − premios), Recargas, Total (= balance + recargas)
r.get('/summary', requireTerminal, h(async (req, res) => {
  const today = await businessDate();
  const from = req.query.from ? isoDate(req.query.from, 'fecha desde') : today;
  const to = req.query.to ? isoDate(req.query.to, 'fecha hasta') : from;
  if (from > to) throw bad('La fecha desde no puede ser mayor que la fecha hasta');
  if ((new Date(to) - new Date(from)) / 864e5 > 62) throw bad('El rango máximo es de 2 meses');
  const tid = req.terminal.id;
  const args = [tid, from, to];

  const byLottery = (await q(
    `select l.name as lottery, sum(p.amount) as sales, sum(coalesce(p.prize,0)) as prizes,
            sum(p.amount * coalesce(cv.pct, 0) / 100) as commission
       from tickets t
       join ticket_plays p on p.ticket_id = t.id
       join lotteries l on l.id = p.lottery_id
       join bancas b on b.id = t.banca_id
       join groups g on g.id = b.group_id
       left join payout_profiles pp on pp.id = coalesce(b.payout_profile_id, g.payout_profile_id)
       left join commission_values cv
              on cv.profile_id = coalesce(b.commission_profile_id, g.commission_profile_id, pp.commission_profile_id)
             and cv.lottery_id = p.lottery_id and cv.play_type = p.play_type
      where t.terminal_id = $1 and t.business_date between $2 and $3 and t.status <> 'void'
      group by l.name, l.sort, l.close_time order by l.sort, l.close_time`, args,
  )).rows.map((x) => {
    const o = { lottery: x.lottery, sales: +x.sales, prizes: +x.prizes, commission: Math.round(x.commission * 100) / 100 };
    o.balance = Math.round((o.sales - o.commission - o.prizes) * 100) / 100;
    return o;
  });

  const tk = (await q(
    `select count(*) filter (where status <> 'void')::int as tickets,
            count(*) filter (where status = 'void')::int as voids,
            coalesce(sum(total) filter (where status = 'void'), 0) as "voidAmount"
       from tickets where terminal_id = $1 and business_date between $2 and $3`, args,
  )).rows[0];

  const list = async (where, order = 'created_at') => (await q(
    `select serial, total, prize_total as prize, status,
            to_char(created_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as "printedAt",
            to_char(paid_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as "paidAt"
       from tickets where ${where} order by ${order}`, args,
  )).rows.map((x) => ({ ...x, total: +x.total, prize: +x.prize }));
  const winners = await list(`terminal_id = $1 and business_date between $2 and $3 and status <> 'void' and prize_total > 0`);
  const voided = await list(`terminal_id = $1 and business_date between $2 and $3 and status = 'void'`);
  const paid = await list(`paid_terminal = $1 and (paid_at at time zone '${TZ}')::date between $2 and $3`, 'paid_at');

  const recharges = (await q(
    `select o.name as operator, count(*)::int as count, sum(x.amount) as amount
       from recharges x join recharge_operators o on o.id = x.operator_id
      where x.terminal_id = $1 and x.business_date between $2 and $3 and x.status in ('pending','done')
      group by o.name order by o.name`, args,
  )).rows.map((x) => ({ ...x, amount: +x.amount }));

  const sum = (arr, k) => Math.round(arr.reduce((s, x) => s + x[k], 0) * 100) / 100;
  const final = { sales: sum(byLottery, 'sales'), prizes: sum(byLottery, 'prizes'), commission: sum(byLottery, 'commission'), recharges: sum(recharges, 'amount') };
  final.balance = Math.round((final.sales - final.commission - final.prizes) * 100) / 100;
  final.total = Math.round((final.balance + final.recharges) * 100) / 100;
  const prizesPaid = sum(winners.filter((w) => w.status === 'paid'), 'prize');

  res.json({
    from, to, date: from, ...tk, final, byLottery, recharges, winners, voided, paid,
    prizes: { won: final.prizes, winners: winners.length, paid: prizesPaid, pending: Math.round((final.prizes - prizesPaid) * 100) / 100 },
    // compatibilidad con la APK anterior
    sales: final.sales, paidPrizes: sum(paid, 'prize'), paidCount: paid.length,
  });
}));

// ---------------------------------------------------------------- menú: tickets pendientes
// Ticket Pendiente = ganadores de la banca que todavía no se han pagado
r.get('/tickets-pending', requireTerminal, h(async (req, res) => {
  const rows = (await q(
    `select t.serial, t.ticket_no as "ticketNo", t.total, t.prize_total as prize, t.business_date as "businessDate",
            to_char(t.created_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as "printedAt"
       from tickets t
      where t.banca_id = $1 and t.status = 'valid' and t.prize_total > 0
        and t.business_date >= (current_date - 90)
      order by t.created_at desc limit 200`, [req.terminal.banca_id],
  )).rows.map((x) => ({ ...x, total: +x.total, prize: +x.prize }));
  res.json({ tickets: rows });
}));

// ---------------------------------------------------------------- menú: Entregar Cuadre
// Monto en Caja = balance de la banca (mismo cálculo que Monitorear Balance)
r.get('/cuadre', requireTerminal, feat('cobrador'), h(async (req, res) => {
  const t = req.terminal;
  const today = await businessDate();
  const { branchBalances } = await import('./admin.js');
  const b = (await branchBalances(t.consortium_id, today, { bancaId: t.banca_id }))[0];
  if (!b) throw notFound('Banca no encontrada');
  const mv = (await q(
    `select max(business_date) filter (where action = 'cobro') as last,
            coalesce(sum(amount) filter (where action = 'cobro' and business_date = $2), 0) as cuadrado_hoy
       from collector_moves where banca_id = $1 and status = 'approved'`, [t.banca_id, today],
  )).rows[0];
  // Balance Anterior = lo que la banca debe hasta ayer (columna de Monitorear Balance),
  // menos lo que ya entregó hoy en cuadres
  const prev = Math.round((b.prev - Number(mv.cuadrado_hoy)) * 100) / 100;
  const salesTotal = Math.round((b.sales + b.pendingSales + b.rechargeSales + b.otherSales) * 100) / 100;
  res.json({
    date: today, lastCuadre: mv.last, prev, prevFull: b.prev, cuadradoHoy: +mv.cuadrado_hoy, balance: b.balance,
    sales: { lottery: b.sales, pending: b.pendingSales, recharges: b.rechargeSales, other: b.otherSales, total: salesTotal },
  });
}));

// ---------------------------------------------------------------- menú: administrativo
// cuadre = la banca entrega el cuadre al cobrador (cobro, resta del balance de la banca)
// efectivo = la banca recibe efectivo del cobrador (entrega, suma)
// gasto = gasto de la banca (resta). Todo se guarda al instante.
// Token del mensajero: los intentos se guardan en la base de datos (no se pierden al reiniciar).
// Cada intento se cuenta ANTES de comparar, en una sola operación: con muchos intentos a la vez
// no se pasa del límite. 5 malos = 15 minutos de espera; 15 malos en el día = hasta mañana.
const TOKEN_DAY_MAX = 15;
async function tokenSlot(t) {
  const day = await businessDate();
  const row = (await q(
    `update terminals set
        token_fails = case when token_fails_day = $2::date then token_fails + 1 else 1 end,
        token_fails_day = $2::date
      where id = $1
        and (token_locked_until is null or token_locked_until < now())
        and not (token_fails_day = $2::date and token_fails >= $3)
      returning token_fails`,
    [t.id, day, TOKEN_DAY_MAX],
  )).rows[0];
  if (!row) throw forbidden('Demasiados intentos con el token. Espere o llame a la oficina.');
  return { day, fails: row.token_fails };
}
async function tokenResult(t, slot, ok) {
  if (ok) { await q('update terminals set token_fails = 0, token_locked_until = null where id = $1', [t.id]); return; }
  if (slot.fails >= TOKEN_DAY_MAX) {
    await q(`update terminals set token_locked_until = (($2::date + 1)::timestamp at time zone '${TZ}') where id = $1`, [t.id, slot.day]);
  } else if (slot.fails % 5 === 0) {
    await q("update terminals set token_locked_until = now() + interval '15 minutes' where id = $1", [t.id]);
  }
}
const POS_MOVE = {
  cuadre: { action: 'cobro', label: 'Cobro Terminal', title: 'Entregar Cuadre' },
  efectivo: { action: 'entrega', label: 'Entrega Custodio', title: 'Recibir Efectivo' },
  gasto: { action: 'gasto', label: 'Gasto', title: 'Registrar Gasto' },
};
const MOVE_TITLE = { cobro: 'Entregar Cuadre', entrega: 'Recibir Efectivo', gasto: 'Gasto' };

r.get('/collectors', requireTerminal, feat('cobrador'), h(async (req, res) => {
  const t = req.terminal;
  const rows = (await q(
    `select c.id, c.name, (c.route_id is not null and c.route_id = b.route_id) as "sameRoute"
       from collectors c, bancas b
      where b.id = $2 and c.consortium_id = $1 and c.active and c.kind = 'custodio'
      order by (c.route_id is not null and c.route_id = b.route_id) desc, c.name`, [t.consortium_id, t.banca_id],
  )).rows;
  res.json({ collectors: rows });
}));

const moveOut = (x) => ({
  id: String(x.id), kind: x.action, title: MOVE_TITLE[x.action], amount: +x.amount, note: x.note || '',
  collector: x.collector || '', businessDate: x.business_date, at: x.at,
  sign: x.action === 'entrega' ? 1 : -1,
});
const MOVE_SELECT = `
  select m.id, m.action, m.amount, m.note, m.business_date, c.name as collector,
         to_char(m.created_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as at
    from collector_moves m left join collectors c on c.id = coalesce(m.collector_id, m.authorized_by)`;

r.post('/moves', requireTerminal, feat('cobrador'), h(async (req, res) => {
  const t = req.terminal;
  const kind = POS_MOVE[req.body.kind];
  if (!kind) throw bad('Tipo de movimiento inválido');
  const amount = num(req.body.amount, 'monto', { min: 1, max: 10_000_000 });
  const note = req.body.note ? String(req.body.note).replace(/[<>]/g, '').trim().slice(0, 200) : '';
  if (kind.action === 'gasto' && !note) throw bad('Escriba el concepto del gasto');
  const clientRef = req.body.clientRef ? String(req.body.clientRef).slice(0, 60) : null;
  // el token del mensajero se revisa antes de guardar, con los intentos en la base de datos
  const token = String(req.body.token || '').trim();
  if (!token) throw bad('Escriba el token del mensajero');
  let custodian = null;
  if (!(clientRef && (await q(`${MOVE_SELECT} where m.terminal_id = $1 and m.client_ref = $2`, [t.id, clientRef])).rows[0])) {
    const slot = await tokenSlot(t);
    custodian = (await q(
      `select id from collectors where consortium_id = $1 and active and kind = 'custodio' and token = $2 limit 1`,
      [t.consortium_id, token],
    )).rows[0]?.id || null;
    await tokenResult(t, slot, !!custodian);
    if (!custodian) throw forbidden('Token incorrecto');
  }
  const out = await tx(async (c) => {
    if (clientRef) {
      const dup = (await c.query(`${MOVE_SELECT} where m.terminal_id = $1 and m.client_ref = $2`, [t.id, clientRef])).rows[0];
      if (dup) return dup;
    }
    let collectorId = null;
    let authorizedBy = null;
    {
      // Entregar Cuadre, Recibir Efectivo y Registrar Gasto: solo se guardan con el token del mensajero
      // (ya revisado arriba, con los intentos guardados)
      collectorId = custodian;
      if (!collectorId) throw forbidden('Token incorrecto');
      // el gasto no se le carga al mensajero: solo queda quién lo autorizó
      if (kind.action === 'gasto') { authorizedBy = collectorId; collectorId = null; }
    }
    const date = await businessDate(c);
    const id = (await c.query(
      `insert into collector_moves (business_date, collector_id, banca_id, terminal_id, action, amount, note, status, label, decided_by, decided_at, client_ref, authorized_by)
       values ($1,$2,$3,$4,$5,$6,$7,'approved',$8,$9, now(), $10, $11) returning id`,
      [date, collectorId, t.banca_id, t.id, kind.action, amount, note || null, kind.label, `terminal:${t.cashier}`, clientRef, authorizedBy],
    )).rows[0].id;
    await audit(`terminal:${t.cashier}`, `pos.move.${req.body.kind}`, { id, amount, collectorId }, c, t.consortium_id);
    return (await c.query(`${MOVE_SELECT} where m.id = $1`, [id])).rows[0];
  });
  res.status(201).json({ move: moveOut(out) });
}));

// Listado de transacciones de la banca
r.get('/moves', requireTerminal, feat('cobrador'), h(async (req, res) => {
  const today = await businessDate();
  const from = req.query.from ? isoDate(req.query.from, 'fecha desde') : today;
  const to = req.query.to ? isoDate(req.query.to, 'fecha hasta') : from;
  if (from > to) throw bad('La fecha desde no puede ser mayor que la fecha hasta');
  if ((new Date(to) - new Date(from)) / 864e5 > 62) throw bad('El rango máximo es de 2 meses');
  const rows = (await q(
    `${MOVE_SELECT} where m.banca_id = $1 and m.status = 'approved' and m.business_date between $2 and $3 order by m.created_at desc`,
    [req.terminal.banca_id, from, to],
  )).rows.map(moveOut);
  const tot = (k) => Math.round(rows.filter((x) => x.kind === k).reduce((s, x) => s + x.amount, 0) * 100) / 100;
  res.json({ from, to, moves: rows, totals: { cobro: tot('cobro'), entrega: tot('entrega'), gasto: tot('gasto') } });
}));

// ---------------------------------------------------------------- menú: mensajes
// La oficina manda avisos (a una banca o a todas); la banca los lee y puede responder.
r.get('/messages', requireTerminal, feat('mensajes-pos'), h(async (req, res) => {
  const t = req.terminal;
  const rows = (await q(
    `select m.id, m.from_office as "fromOffice", m.body, m.banca_id is null as "toAll",
            to_char(m.created_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as at,
            (m.from_office and r.message_id is null) as unread
       from pos_messages m
       left join pos_message_reads r on r.message_id = m.id and r.banca_id = $2
      where m.consortium_id = $1 and (m.banca_id = $2 or (m.banca_id is null and m.from_office))
        and m.created_at > now() - interval '60 days'
      order by m.created_at desc limit 100`, [t.consortium_id, t.banca_id],
  )).rows.map((x) => ({ ...x, id: String(x.id) }));
  if (req.query.markRead !== '0') {
    await q(
      `insert into pos_message_reads (message_id, banca_id)
       select m.id, $2 from pos_messages m
        where m.consortium_id = $1 and m.from_office and (m.banca_id = $2 or m.banca_id is null)
       on conflict do nothing`, [t.consortium_id, t.banca_id],
    );
  }
  res.json({ messages: rows, unread: rows.filter((x) => x.unread).length });
}));

r.post('/messages', requireTerminal, feat('mensajes-pos'), h(async (req, res) => {
  const t = req.terminal;
  const body = str(req.body.body, 'mensaje', { max: 500 }).replace(/[<>]/g, '');
  const row = (await q(
    `insert into pos_messages (consortium_id, banca_id, from_office, body, created_by) values ($1,$2,false,$3,$4)
     returning id`, [t.consortium_id, t.banca_id, body, `terminal:${t.cashier}`],
  )).rows[0];
  res.status(201).json({ id: String(row.id) });
}));

export default r;
