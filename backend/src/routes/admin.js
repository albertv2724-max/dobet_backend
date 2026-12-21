import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { loginUserLimiter } from '../limits.js';
import { q, tx, businessDate, audit, TZ } from '../db.js';
import { sign, requireAdmin, requireSuper, guardedLogin } from '../auth.js';
import { settleLottery } from '../settle.js';
import { REPORTS } from '../reports.js';
import { runReader, getSettings as getAutoSettings, cleanDomain, MAX_AI_SOURCES } from '../results-reader.js';
import { getState as getEnloteriaState } from '../enloteria.js';
import { providerNames } from '../recharge-provider.js';
import { saveResultFor, approveSuggestionAll, rejectSuggestion } from '../results-approve.js';
import { waSettings, waConfigured, waText, WA_DEFAULTS } from '../whatsapp.js';
import { askAssistant } from '../assistant.js';
import { normCode } from '../device-code.js';
import { sendCode, checkCode, twofaOff, maskPhone } from '../twofa.js';
import { APP_UPDATE_DEFAULTS } from './pos.js';
import {
  h, bad, notFound, forbidden, str, num, bool, isoDate, twoDigits, hash, verify, genPairCode, randomDigits, pingStatus,
  HttpError,
} from '../util.js';

const r = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.ADMIN_LOGIN_LIMIT) || 20, // intentos por IP cada 15 min
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos. Espere unos minutos.' },
});

r.post('/login', loginLimiter, loginUserLimiter, h(async (req, res) => {
  const username = str(req.body.username, 'usuario', { max: 60 }).toLowerCase();
  const password = str(req.body.password, 'clave', { max: 100 });
  const row = (await q(
    `select a.*, k.active as consortium_active
       from admin_users a join consortiums k on k.id = a.consortium_id where lower(a.username) = $1`,
    [username],
  )).rows[0];
  await guardedLogin('admin_users', row, () => verify(password, row.password_hash), req.ip);
  if (!row.consortium_active && !row.is_super) throw forbidden('Consorcio desactivado');
  // doble verificación del superadmin: el token solo sale después del código de WhatsApp
  if (row.is_super && row.twofa_enabled && row.twofa_phone && !twofaOff()) {
    let challenge;
    try { challenge = await sendCode(row.id, 'login', row.twofa_phone); } catch (e) {
      if (e.status) throw e;
      throw new HttpError(503, `No se pudo enviar el código por WhatsApp: ${e.message}`);
    }
    return res.json({ twofa: true, challenge, phone: maskPhone(row.twofa_phone) });
  }
  res.json({ token: sign({ typ: 'admin', sub: row.id }, '8h') });
}));

// segundo paso: el código que llegó por WhatsApp
r.post('/login/verify', loginLimiter, loginUserLimiter, h(async (req, res) => {
  const row = await checkCode(req.body.challenge, req.body.code, 'login');
  await audit(`admin:${row.admin_id}`, 'admin.login.2fa', {}, undefined, null);
  res.json({ token: sign({ typ: 'admin', sub: row.admin_id }, '8h') });
}));

r.use(requireAdmin);

// Opciones que el superadministrador le apagó al consorcio: el servidor también las bloquea
// (no basta con esconderlas en el panel). Ruta -> opciones; se bloquea si TODAS están apagadas.
// Grupos y Bancas solo se bloquean al cambiar: otras pantallas necesitan leerlos.
const ROUTE_FEATS = {
  routes: ['rutas'], terminals: ['terminales'], commissions: ['comisiones'], payouts: ['pagos'], limits: ['limites'],
  'limit-alerts': ['tope'], results: ['digitacion', 'premios', 'pizarra'], 'auto-results': ['pizarra-auto'],
  'recharge-settings': ['recargas'], recharges: ['recargas'], supervisors: ['supervisores'],
  'accounting-accounts': ['cuentas-contables'], balance: ['monitorear-balance'], moves: ['registrar-movimiento'],
  collectors: ['cobrador'], responsables: ['cobrador'], 'custodian-groups': ['cobrador'], 'cash-accounts': ['cobrador'],
  'pos-messages': ['mensajes-pos'], monitor: ['monitor'], tickets: ['manejo-ticket'], reports: ['reportes-menu', 'reporte-ventas'],
};
const WRITE_FEATS = { groups: ['grupo-banca'], bancas: ['bancas'] };
r.use(h(async (req, _res, next) => {
  if (req.admin.is_super) return next();
  const seg = (req.path.split('/')[1] || '').toLowerCase(); // Express no distingue mayúsculas: /Terminals llega a la misma ruta
  const feats = ROUTE_FEATS[seg] || (req.method !== 'GET' && WRITE_FEATS[seg]);
  if (!feats) return next();
  const off = (await q('select features_off from consortiums where id = $1', [req.cid])).rows[0]?.features_off || [];
  if (feats.every((f) => off.includes(f))) throw forbidden('Esta opción no está activa para su consorcio');
  next();
}));
const who = (req) => `admin:${req.admin.username}`;

// ---------------------------------------------------------------- aislamiento por consorcio
// Toda referencia por id se comprueba contra el consorcio del administrador: un consorcio
// nunca puede leer ni tocar datos de otro, aunque adivine un id.
const OWN = {
  groups: 'select 1 from groups where id = $1 and consortium_id = $2',
  routes: 'select 1 from routes r join groups g on g.id = r.group_id where r.id = $1 and g.consortium_id = $2',
  bancas: 'select 1 from bancas where id = $1 and consortium_id = $2',
  terminals: 'select 1 from terminals t join bancas b on b.id = t.banca_id where t.id = $1 and b.consortium_id = $2',
  collectors: 'select 1 from collectors where id = $1 and consortium_id = $2',
  custodian_groups: 'select 1 from custodian_groups where id = $1 and consortium_id = $2',
  moves: 'select 1 from collector_moves m left join collectors c on c.id = m.collector_id left join bancas b on b.id = m.banca_id where m.id = $1 and coalesce(c.consortium_id, b.consortium_id) = $2',
};
async function own(kind, rawId, cid, c = { query: q }) {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id < 1) throw notFound();
  if (!(await c.query(OWN[kind], [id, cid])).rows[0]) throw notFound();
  return id;
}
/** Igual que own(), pero acepta vacío (devuelve null). */
const ownOpt = (kind, rawId, cid, c) => (rawId ? own(kind, rawId, cid, c) : null);

// ---------------------------------------------------------------- doble verificación (solo superadmin)
r.get('/twofa', requireSuper, h(async (req, res) => {
  const a = (await q('select twofa_enabled, twofa_phone from admin_users where id = $1', [req.admin.id])).rows[0];
  res.json({ enabled: a.twofa_enabled, phone: a.twofa_phone ? maskPhone(a.twofa_phone) : '', whatsapp: waConfigured(), emergencyOff: twofaOff() });
}));
// 1) mandar un código de prueba al número
r.post('/twofa/start', requireSuper, h(async (req, res) => {
  // cambiar el teléfono de la doble verificación pide la clave, igual que apagarla
  const me = (await q('select password_hash from admin_users where id = $1', [req.admin.id])).rows[0];
  if (!(await verify(str(req.body.password, 'clave', { max: 100 }), me.password_hash))) throw forbidden('Clave incorrecta');
  const phone = String(req.body.phone || '').replace(/\D/g, '');
  if (phone.length < 10 || phone.length > 15) throw bad('Escriba el número de WhatsApp con el código del país (ej. 18095551234)');
  let challenge;
  try { challenge = await sendCode(req.admin.id, 'setup', phone); } catch (e) {
    if (e.status) throw e;
    throw new HttpError(503, `No se pudo enviar el código por WhatsApp: ${e.message}`);
  }
  res.json({ challenge, phone: maskPhone(phone) });
}));
// 2) si el código llegó y está bien, se activa
r.post('/twofa/confirm', requireSuper, h(async (req, res) => {
  const row = await checkCode(req.body.challenge, req.body.code, 'setup');
  if (row.admin_id !== req.admin.id) throw forbidden();
  await q('update admin_users set twofa_enabled = true, twofa_phone = $2 where id = $1', [req.admin.id, row.phone]);
  await audit(who(req), 'admin.2fa.on', { phone: maskPhone(row.phone) }, undefined, req.cid);
  res.json({ enabled: true, phone: maskPhone(row.phone) });
}));
// apagar: pide la clave
r.post('/twofa/disable', requireSuper, h(async (req, res) => {
  const a = (await q('select password_hash from admin_users where id = $1', [req.admin.id])).rows[0];
  if (!(await verify(str(req.body.password, 'clave', { max: 100 }), a.password_hash))) throw forbidden('Clave incorrecta');
  await q('update admin_users set twofa_enabled = false where id = $1', [req.admin.id]);
  await audit(who(req), 'admin.2fa.off', {}, undefined, req.cid);
  res.json({ enabled: false });
}));

// Cambiar mi clave: pide la clave actual; cierra las demás sesiones abiertas
r.post('/me/password', h(async (req, res) => {
  const cur = str(req.body.current, 'clave actual', { max: 100 });
  const next = str(req.body.password, 'clave nueva', { min: 10, max: 100 });
  if (!/\d/.test(next) || !/[a-zA-Z]/.test(next)) throw bad('La clave nueva debe tener letras y números (mínimo 10)');
  const a = (await q('select password_hash from admin_users where id = $1', [req.admin.id])).rows[0];
  if (!(await verify(cur, a.password_hash))) throw forbidden('La clave actual no es correcta');
  await q('update admin_users set password_hash = $2, tokens_valid_after = now() where id = $1', [req.admin.id, await hash(next)]);
  await audit(who(req), 'admin.password', {}, undefined, req.cid);
  res.json({ token: sign({ typ: 'admin', sub: req.admin.id }, '8h') });
}));

r.get('/me', h(async (req, res) => {
  const k = (await q('select id, slug, name, max_bancas, active, features_off from consortiums where id = $1', [req.cid])).rows[0];
  // el superadministrador siempre ve todas las opciones
  const featuresOff = req.admin.is_super ? [] : (k?.features_off || []);
  res.json({ username: req.admin.username, isSuper: req.admin.is_super, consortium: k, featuresOff });
}));

/** Opciones del panel que se le pueden apagar a un consorcio (las tarjetas del inicio). */
const FEATURE_KEYS = new Set([
  'kpis', 'grupo-banca', 'rutas', 'bancas', 'terminales',
  'monitor', 'monitorear-sucursales', 'manejo-ticket', 'digitacion', 'loterias', 'comisiones', 'limites', 'pagos', 'premios', 'controles',
  'grupos-admin', 'cobrador', 'app-pos', 'pizarra-auto', 'mensajes-pos', 'recargas', 'supervisores', 'cuentas-contables',
  'monitorear-balance', 'registrar-movimiento', 'reportes-menu', 'reporte-ventas', 'tope', 'pizarra',
]);
function featuresOff(v) {
  if (!Array.isArray(v)) throw bad('Opciones inválidas');
  const out = [...new Set(v.map(String))];
  const badKey = out.find((k) => !FEATURE_KEYS.has(k));
  if (badKey) throw bad(`Opción desconocida: ${badKey}`);
  return out;
}

// ---------------------------------------------------------------- grupos
const GROUP_FIELDS = ['commission_pct', 'pay_q1', 'pay_q2', 'pay_q3', 'pay_pale', 'pay_pale23', 'pay_tripleta', 'pay_tripleta2'];

function groupPayload(b, partial = false) {
  const out = {};
  if (!partial || b.name !== undefined) out.name = str(b.name, 'nombre', { max: 100 });
  if (b.manager !== undefined) out.manager = b.manager ? str(b.manager, 'encargado', { max: 100 }) : null;
  if (b.phone !== undefined) out.phone = b.phone ? str(b.phone, 'teléfono', { max: 40 }) : null;
  for (const f of GROUP_FIELDS) {
    if (b[f] !== undefined) out[f] = num(b[f], f, { min: 0, max: 1e7 });
  }
  if (b.void_minutes !== undefined) out.void_minutes = num(b.void_minutes, 'void_minutes', { min: 0, max: 1440 });
  if (b.pay_days !== undefined) out.pay_days = num(b.pay_days, 'pay_days', { min: 0, max: 3650 });
  if (b.pay_scope !== undefined) {
    if (!['banca', 'group'].includes(b.pay_scope)) throw bad('pay_scope inválido');
    out.pay_scope = b.pay_scope;
  }
  if (b.active !== undefined) out.active = bool(b.active);
  if (b.config !== undefined) out.config = cfgJson(b.config);
  if (b.limitProfileId !== undefined) out.limit_profile_id = b.limitProfileId ? num(b.limitProfileId, 'límites', { min: 1 }) : null;
  if (b.commissionProfileId !== undefined) out.commission_profile_id = b.commissionProfileId ? num(b.commissionProfileId, 'comisión', { min: 1 }) : null;
  if (b.payoutProfileId !== undefined) out.payout_profile_id = b.payoutProfileId ? num(b.payoutProfileId, 'pago', { min: 1 }) : null;
  return out;
}

/** Comprueba que los registros de comisión / pago existan. */
async function checkProfiles(d, c = { query: q }) {
  if (d.commission_profile_id && !(await c.query('select 1 from commission_profiles where id = $1', [d.commission_profile_id])).rows[0]) {
    throw bad('Registro de comisión no existe');
  }
  if (d.payout_profile_id && !(await c.query('select 1 from payout_profiles where id = $1', [d.payout_profile_id])).rows[0]) {
    throw bad('Registro de pagos no existe');
  }
}

async function checkLimitProfile(id) {
  if (id && !(await q('select 1 from limit_profiles where id = $1', [id])).rows[0]) throw bad('Registro de límites no existe');
}

function cfgJson(v) {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  const s = JSON.stringify(o);
  if (s.length > 30000) throw bad('Configuración demasiado grande');
  return s;
}

function insertSql(table, data) {
  const keys = Object.keys(data);
  return {
    text: `insert into ${table} (${keys.join(',')}) values (${keys.map((_, i) => `$${i + 1}`).join(',')}) returning *`,
    values: keys.map((k) => data[k]),
  };
}

function updateSql(table, id, data) {
  const keys = Object.keys(data);
  if (!keys.length) throw bad('Nada que actualizar');
  return {
    text: `update ${table} set ${keys.map((k, i) => `${k} = $${i + 1}`).join(',')} where id = $${keys.length + 1} returning *`,
    values: [...keys.map((k) => data[k]), id],
  };
}

r.get('/groups', h(async (req, res) => {
  res.json({ groups: (await q('select * from groups where consortium_id = $1 order by name', [req.cid])).rows });
}));

r.post('/groups', h(async (req, res) => {
  const gp = groupPayload(req.body);
  await checkLimitProfile(gp.limit_profile_id);
  await checkProfiles(gp);
  const s = insertSql('groups', { ...gp, consortium_id: req.cid });
  const row = (await q(s.text, s.values)).rows[0];
  await audit(who(req), 'group.create', { id: row.id }, undefined, req.cid);
  res.status(201).json({ group: row });
}));

r.put('/groups/:id', h(async (req, res) => {
  const gp = groupPayload(req.body, true);
  await checkLimitProfile(gp.limit_profile_id);
  await checkProfiles(gp);
  const s = updateSql('groups', await own('groups', req.params.id, req.cid), gp);
  const row = (await q(s.text, s.values)).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'group.update', { id: row.id }, undefined, req.cid);
  res.json({ group: row });
}));

/** Activa/apaga todas las terminales de un grupo (equivale a "Grupos Admin"). */
r.post('/groups/:id/terminals-state', h(async (req, res) => {
  const active = bool(req.body.active);
  const id = await own('groups', req.params.id, req.cid);
  const n = await tx(async (c) => {
    await c.query('update bancas set active = $2 where group_id = $1', [id, active]);
    const u = await c.query(
      'update terminals set active = $2 where banca_id in (select id from bancas where group_id = $1)',
      [id, active],
    );
    await audit(who(req), 'group.terminals_state', { id, active }, c, req.cid);
    return u.rowCount;
  });
  res.json({ ok: true, terminals: n });
}));

// ---------------------------------------------------------------- rutas
r.get('/routes', h(async (req, res) => {
  const rows = (await q(
    `select r.*, g.name as group_name,
            (select count(*) from bancas b where b.route_id = r.id) as bancas
       from routes r join groups g on g.id = r.group_id
      where ($1::int is null or r.group_id = $1) and g.consortium_id = $2
      order by g.name, r.name`,
    [req.query.groupId ? Number(req.query.groupId) : null, req.cid],
  )).rows;
  res.json({ routes: rows });
}));

r.post('/routes', h(async (req, res) => {
  const row = (await q(
    'insert into routes (name, group_id, days, collector_name) values ($1,$2,$3,$4) returning *',
    [str(req.body.name, 'nombre', { max: 100 }), await own('groups', num(req.body.groupId, 'grupo', { min: 1 }), req.cid), req.body.days ? str(req.body.days, 'días', { max: 60 }) : 'Lun-Dom',
      req.body.collectorName ? String(req.body.collectorName).trim().slice(0, 100) : null],
  )).rows[0];
  res.status(201).json({ route: row });
}));

r.delete('/routes/:id', h(async (req, res) => {
  await q('delete from routes where id = $1', [await own('routes', req.params.id, req.cid)]);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- bancas y terminales
async function createBancaWithTerminal(c, b, cid) {
  const code = String(b.code ?? '').replace(/\D/g, '');
  if (!code) throw bad('El código de banca debe ser numérico');
  const name = str(b.name, 'nombre', { max: 100 });
  const groupId = await own('groups', num(b.groupId, 'grupo', { min: 1 }), cid, c);
  const routeId = await ownOpt('routes', b.routeId, cid, c);
  const limitProfileId = b.limitProfileId ? num(b.limitProfileId, 'límites', { min: 1 }) : null;
  const prof = {
    commission_profile_id: b.commissionProfileId ? num(b.commissionProfileId, 'comisión', { min: 1 }) : null,
    payout_profile_id: b.payoutProfileId ? num(b.payoutProfileId, 'pago', { min: 1 }) : null,
  };
  await checkProfiles(prof, c);
  if (limitProfileId && !(await c.query('select 1 from limit_profiles where id = $1', [limitProfileId])).rows[0]) {
    throw bad('Registro de límites no existe');
  }

  // Límite de bancas del plan del consorcio (se bloquea la fila para contar sin carreras)
  const k = (await c.query('select cashier_prefix, max_bancas from consortiums where id = $1 for update', [cid])).rows[0];
  if (k.max_bancas > 0) {
    const used = (await c.query('select count(*)::int as n from bancas where consortium_id = $1', [cid])).rows[0].n;
    if (used >= k.max_bancas) throw bad(`Su plan permite hasta ${k.max_bancas} bancas`);
  }

  const banca = (await c.query(
    `insert into bancas (code, name, group_id, route_id, daily_limit, max_play, header1, header2, address, phone, footer, config,
                         consortium_id, limit_profile_id, commission_profile_id, payout_profile_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning *`,
    [
      code, name, groupId, routeId,
      num(b.dailyLimit, 'límite diario', { min: 0, def: 0, required: false }),
      num(b.maxPlay, 'máx. jugada', { min: 0, def: 0, required: false }),
      b.header1 ?? null, b.header2 ?? null, b.address ?? null, b.phone ?? null, b.footer ?? null,
      JSON.stringify(b.config && typeof b.config === 'object' ? b.config : {}), cid, limitProfileId,
      prof.commission_profile_id, prof.payout_profile_id,
    ],
  )).rows[0];

  // Cada banca nace con su terminal #1. La clave inicial es aleatoria y se muestra una sola vez.
  const password = b.password ? str(b.password, 'clave', { min: 6, max: 100 }) : randomDigits(6);
  const pairCode = genPairCode();
  const term = (await c.query(
    `insert into terminals (banca_id, terminal_no, name, cashier, password_hash, pair_code, printer_type)
     values ($1, 1, $2, $3, $4, $5, $6) returning id, cashier`,
    [banca.id, `${name} - POS 1`, `${k.cashier_prefix}${code}`, await hash(password), pairCode, ['bt58', 'bt80', 'sunmi'].includes(b.printerType) ? b.printerType : 'bt58'],
  )).rows[0];
  return { banca, terminal: { id: term.id, cashier: term.cashier, initialPassword: password, pairCode } };
}

r.get('/bancas', h(async (req, res) => {
  const rows = (await q(
    `select b.*, g.name as group_name, r.name as route_name
       from bancas b join groups g on g.id = b.group_id left join routes r on r.id = b.route_id
      where ($1::int is null or b.group_id = $1)
        and ($2::int is null or b.route_id = $2)
        and ($3::text is null or b.code ilike $3 or b.name ilike $3)
        and b.consortium_id = $4
      order by b.code`,
    [
      req.query.groupId ? Number(req.query.groupId) : null,
      req.query.routeId ? Number(req.query.routeId) : null,
      req.query.q ? `%${String(req.query.q).slice(0, 60)}%` : null, req.cid,
    ],
  )).rows;
  res.json({ bancas: rows });
}));

r.post('/bancas', h(async (req, res) => {
  const out = await tx((c) => createBancaWithTerminal(c, req.body, req.cid));
  await audit(who(req), 'banca.create', { id: out.banca.id }, undefined, req.cid);
  res.status(201).json(out);
}));

/** Genera varias bancas de golpe ("Generar Automáticas"). Devuelve las claves iniciales una sola vez. */
r.post('/bancas/batch', h(async (req, res) => {
  if (Array.isArray(req.body.items)) {
    if (!req.body.items.length || req.body.items.length > 100) throw bad('Lote inválido (1 a 100 bancas)');
    const made = await tx(async (c) => {
      const list = [];
      for (const it of req.body.items) {
        list.push(await createBancaWithTerminal(c, {
          code: it.code, name: it.name, groupId: req.body.groupId, routeId: req.body.routeId || null,
          dailyLimit: it.dailyLimit ?? req.body.dailyLimit, printerType: req.body.printerType,
        }, req.cid));
      }
      return list;
    });
    await audit(who(req), 'banca.batch', { qty: made.length }, undefined, req.cid);
    return res.status(201).json({ created: made.map((x) => ({ code: x.banca.code, name: x.banca.name, ...x.terminal })) });
  }
  const qty = num(req.body.quantity, 'cantidad', { min: 1, max: 100 });
  const raw = String(req.body.startCode ?? '').replace(/\D/g, '');
  if (!raw) throw bad('Código inicial inválido');
  const width = raw.length;
  const start = parseInt(raw, 10);
  const prefix = str(req.body.prefix, 'prefijo', { max: 80 });
  const created = await tx(async (c) => {
    const list = [];
    for (let i = 0; i < qty; i++) {
      const code = String(start + i).padStart(width, '0');
      list.push(await createBancaWithTerminal(c, {
        code, name: `${prefix} #${code}`, groupId: req.body.groupId, routeId: req.body.routeId,
        dailyLimit: req.body.dailyLimit, printerType: req.body.printerType,
      }, req.cid));
    }
    return list;
  });
  await audit(who(req), 'banca.batch', { qty, startCode: raw }, undefined, req.cid);
  res.status(201).json({ created: created.map((x) => ({ code: x.banca.code, name: x.banca.name, ...x.terminal })) });
}));

r.put('/bancas/:id', h(async (req, res) => {
  const b = req.body;
  const data = {};
  if (b.name !== undefined) data.name = str(b.name, 'nombre', { max: 100 });
  if (b.groupId !== undefined) data.group_id = await own('groups', num(b.groupId, 'grupo', { min: 1 }), req.cid);
  if (b.routeId !== undefined) data.route_id = await ownOpt('routes', b.routeId, req.cid);
  if (b.limitProfileId !== undefined) {
    data.limit_profile_id = b.limitProfileId ? num(b.limitProfileId, 'límites', { min: 1 }) : null;
    await checkLimitProfile(data.limit_profile_id);
  }
  if (b.commissionProfileId !== undefined) data.commission_profile_id = b.commissionProfileId ? num(b.commissionProfileId, 'comisión', { min: 1 }) : null;
  if (b.payoutProfileId !== undefined) data.payout_profile_id = b.payoutProfileId ? num(b.payoutProfileId, 'pago', { min: 1 }) : null;
  await checkProfiles(data);
  if (b.dailyLimit !== undefined) data.daily_limit = num(b.dailyLimit, 'límite', { min: 0 });
  if (b.maxPlay !== undefined) data.max_play = num(b.maxPlay, 'máx. jugada', { min: 0 });
  for (const f of ['header1', 'header2', 'address', 'phone', 'footer']) {
    if (b[f] !== undefined) data[f] = b[f] ? String(b[f]).slice(0, 200) : null;
  }
  if (b.config !== undefined) data.config = JSON.stringify(b.config || {});
  if (b.active !== undefined) data.active = bool(b.active);
  const s = updateSql('bancas', await own('bancas', req.params.id, req.cid), data);
  const row = (await q(s.text, s.values)).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'banca.update', { id: row.id }, undefined, req.cid);
  res.json({ banca: row });
}));

r.get('/terminals', h(async (req, res) => {
  const rows = (await q(
    `select t.id, t.banca_id, t.terminal_no, t.name, t.cashier, t.active, t.printer_type, t.perms,
            t.pair_code, (t.device_id is not null) as bound, t.device_bound_at, t.last_login, t.last_ping,
            b.code as banca_code, b.name as banca_name, g.id as group_id, g.name as group_name
       from terminals t join bancas b on b.id = t.banca_id join groups g on g.id = b.group_id
      where ($1::int is null or g.id = $1)
        and ($2::int is null or b.id = $2)
        and ($3::text is null or b.code ilike $3 or b.name ilike $3 or t.pair_code ilike $3)
        and b.consortium_id = $4
      order by b.code, t.terminal_no`,
    [
      req.query.groupId ? Number(req.query.groupId) : null,
      req.query.bancaId ? Number(req.query.bancaId) : null,
      req.query.q ? `%${String(req.query.q).slice(0, 60)}%` : null, req.cid,
    ],
  )).rows;
  const now = Date.now();
  res.json({ terminals: rows.map((t) => ({ ...t, ping: pingStatus(t.last_ping, now) })) });
}));

r.put('/terminals/:id', h(async (req, res) => {
  const b = req.body;
  const data = {};
  if (b.name !== undefined) data.name = str(b.name, 'nombre', { max: 100 });
  if (b.active !== undefined) data.active = bool(b.active);
  if (b.printerType !== undefined) {
    if (!['bt58', 'bt80', 'sunmi'].includes(b.printerType)) throw bad('Tipo de impresora inválido');
    data.printer_type = b.printerType;
  }
  if (b.perms !== undefined) {
    data.perms = JSON.stringify({ void: b.perms.void !== false, pay: b.perms.pay !== false });
  }
  if (b.password !== undefined) {
    data.password_hash = await hash(str(b.password, 'clave', { min: 6, max: 100 }));
    data.tokens_valid_after = new Date(); // la POS que estaba dentro tiene que entrar otra vez
  }
  if (b.config !== undefined) data.config = cfgJson(b.config);
  const s = updateSql('terminals', await own('terminals', req.params.id, req.cid), data);
  const row = (await q(s.text, s.values)).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'terminal.update', { id: row.id, fields: Object.keys(data) }, undefined, req.cid);
  res.json({ ok: true });
}));

r.delete('/terminals/:id', h(async (req, res) => {
  const row = (await q('delete from terminals where id = $1 returning id', [await own('terminals', req.params.id, req.cid)])).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'terminal.delete', { id: row.id }, undefined, req.cid);
  res.json({ ok: true });
}));

r.delete('/bancas/:id', h(async (req, res) => {
  const row = (await q('delete from bancas where id = $1 returning id, code', [await own('bancas', req.params.id, req.cid)])).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'banca.delete', { id: row.id, code: row.code }, undefined, req.cid);
  res.json({ ok: true });
}));

/** Nuevo Código de Validación: desvincula el dispositivo actual y permite enlazar otro. */
r.post('/terminals/:id/pair-code', h(async (req, res) => {
  const code = genPairCode();
  const row = (await q(
    `update terminals set pair_code = $2, device_id = null, device_bound_at = null
      where id = $1 returning id`,
    [await own('terminals', req.params.id, req.cid), code],
  )).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'terminal.pair_code', { id: row.id }, undefined, req.cid);
  res.json({ pairCode: code });
}));

/** Autoriza el teléfono cuyo Código de Validación mandó el encargado. El teléfono anterior queda fuera. */
r.post('/terminals/:id/authorize-device', h(async (req, res) => {
  const code = normCode(req.body?.code);
  if (!/^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(code)) throw bad('Código de validación inválido (8 letras y números, por ejemplo AB3D-7KMP)');
  const row = (await q(
    `update terminals set device_auth = $2, device_auth_at = now(), device_id = null, device_bound_at = null, pair_code = null
      where id = $1 returning id, cashier`,
    [await own('terminals', req.params.id, req.cid), code],
  )).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'terminal.authorize_device', { id: row.id, code }, undefined, req.cid);
  res.json({ ok: true, code });
}));

r.post('/terminals/:id/unbind', h(async (req, res) => {
  const row = (await q(
    'update terminals set device_id = null, device_bound_at = null where id = $1 returning id',
    [await own('terminals', req.params.id, req.cid)],
  )).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'terminal.unbind', { id: row.id }, undefined, req.cid);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- loterías y premios
const LOTTERY_COLS = `l.id, l.name, l.abbr, l.sort, l.active, l.product_unique, l.lottery_type,
       l.allow_emergency, l.auto_prize, l.schedule,
       to_char(l.close_time,'HH24:MI') as close_time, to_char(l.open_time,'HH24:MI') as open_time,
       to_char(l.max_close_time,'HH24:MI') as max_close_time,
       to_char(lottery_close_today(l, '${TZ}'),'HH24:MI') as close_today,
       lottery_plays_today(l, '${TZ}') as plays_today,
       lottery_open_now(l, '${TZ}') as open_now,
       l.emergency_closed_on = (now() at time zone '${TZ}')::date as emergency_today`;

r.get('/lotteries', h(async (_req, res) => {
  res.json({ lotteries: (await q(
    `select ${LOTTERY_COLS} from lotteries l order by l.sort, l.close_time`,
  )).rows });
}));

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function hhmm(v, name, required = true) {
  if ((v === undefined || v === null || v === '') && !required) return null;
  const s = String(v ?? '');
  if (!HHMM.test(s)) throw bad(`${name}: hora inválida (use HH:MM)`);
  return s;
}
const closeTime = (v) => hhmm(v, 'Hora de cierre');

/** Valida el formulario de lotería. partial = solo los campos enviados (para editar). */
function lotteryPayload(b, partial = false) {
  const d = {};
  const has = (k) => !partial || b[k] !== undefined;
  if (has('name')) d.name = str(b.name, 'descripción', { max: 60 });
  if (b.abbr !== undefined) d.abbr = String(b.abbr ?? '').trim().toUpperCase().slice(0, 10);
  if (b.sort !== undefined) d.sort = num(b.sort, 'prioridad', { min: 0, max: 999 });
  if (b.active !== undefined) d.active = bool(b.active);
  if (b.productUnique !== undefined) {
    const v = b.productUnique || null;
    if (v && !['quiniela', 'pale', 'tripleta'].includes(v)) throw bad('Producto único inválido');
    d.product_unique = v;
  }
  if (b.lotteryType !== undefined) {
    if (!['local', 'internacional'].includes(b.lotteryType)) throw bad('Tipo de lotería inválido');
    d.lottery_type = b.lotteryType;
  }
  if (b.allowEmergency !== undefined) d.allow_emergency = bool(b.allowEmergency);
  if (b.autoPrize !== undefined) d.auto_prize = bool(b.autoPrize, false);
  if (b.openTime !== undefined) d.open_time = hhmm(b.openTime, 'Hora de apertura');
  if (b.maxCloseTime !== undefined) d.max_close_time = hhmm(b.maxCloseTime, 'Hora máxima de cierre', false);
  if (has('closeTime') && b.closeTime !== undefined) d.close_time = closeTime(b.closeTime);
  if (b.schedule !== undefined) {
    if (!Array.isArray(b.schedule) || b.schedule.length !== 7) throw bad('El horario debe tener los 7 días');
    const DAYS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
    d.schedule = b.schedule.map((x, i) => {
      const on = bool(x?.on, false);
      const close = hhmm(x?.close, `Cierre del ${DAYS[i]}`, !on);
      const draw = hhmm(x?.draw, `Sorteo del ${DAYS[i]}`, false);
      return { on, close: close || null, draw: draw || null };
    });
    if (!d.schedule.some((x) => x.on)) throw bad('La lotería debe jugar al menos un día');
    // La hora de cierre general queda como la primera del horario (para ordenar)
    if (!d.close_time) d.close_time = d.schedule.find((x) => x.on).close;
  }
  return d;
}

/** Revisa que los horarios tengan sentido (apertura < cierre ≤ hora máxima). */
function checkHours(l) {
  const open = l.open_time || '00:00';
  const max = l.max_close_time;
  const closes = (l.schedule && l.schedule.length ? l.schedule.filter((x) => x.on).map((x) => x.close) : [l.close_time]);
  for (const c of closes) {
    if (c <= open) throw bad(`La hora de cierre (${c}) debe ser después de la apertura (${open})`);
    if (max && c > max) throw bad(`La hora de cierre (${c}) pasa la hora máxima de cierre (${max})`);
  }
}

async function assertUniqueName(name, id = null) {
  if (!name) return;
  const dup = (await q('select 1 from lotteries where lower(name) = lower($1) and id is distinct from $2', [name, id])).rows[0];
  if (dup) throw bad(`Ya existe una lotería llamada "${name}"`);
}

async function lotteryRow(id) {
  return (await q(`select ${LOTTERY_COLS} from lotteries l where l.id = $1`, [id])).rows[0];
}

r.post('/lotteries', requireSuper, h(async (req, res) => {
  const d = lotteryPayload(req.body);
  if (!d.close_time) throw bad('Indique la hora de cierre');
  await assertUniqueName(d.name);
  const id = (req.body.id ? str(req.body.id, 'id', { max: 40 }) : d.name).toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!id) throw bad('Identificador inválido');
  checkHours({ open_time: d.open_time, max_close_time: d.max_close_time, schedule: d.schedule, close_time: d.close_time });
  const data = { id, ...d, schedule: JSON.stringify(d.schedule || []) };
  const s = insertSql('lotteries', data);
  await q(s.text, s.values);
  await audit(who(req), 'lottery.create', { id }, undefined, req.cid);
  res.status(201).json({ lottery: await lotteryRow(id) });
}));

r.put('/lotteries/:id', requireSuper, h(async (req, res) => {
  const id = String(req.params.id);
  const cur = (await q(
    `select to_char(open_time,'HH24:MI') as open_time, to_char(max_close_time,'HH24:MI') as max_close_time,
            to_char(close_time,'HH24:MI') as close_time, schedule from lotteries where id = $1`, [id],
  )).rows[0];
  if (!cur) throw notFound();
  const d = lotteryPayload(req.body, true);
  if (!Object.keys(d).length) throw bad('Nada que actualizar');
  await assertUniqueName(d.name, id);
  checkHours({ ...cur, ...d });
  if (d.schedule) d.schedule = JSON.stringify(d.schedule);
  const s = updateSql('lotteries', id, d);
  await q(s.text, s.values);
  await audit(who(req), 'lottery.update', { id, fields: Object.keys(d) }, undefined, req.cid);
  res.json({ lottery: await lotteryRow(id) });
}));

/** Cierre de emergencia: cierra la venta solo por hoy (o la reabre). Afecta a todos los consorcios. */
r.post('/lotteries/:id/emergency', requireSuper, h(async (req, res) => {
  const id = String(req.params.id);
  const l = (await q('select allow_emergency from lotteries where id = $1', [id])).rows[0];
  if (!l) throw notFound();
  const close = bool(req.body.closed);
  if (close && !l.allow_emergency) throw bad('Esta lotería no permite cierre de emergencia');
  await q(
    `update lotteries set emergency_closed_on = ${close ? `(now() at time zone '${TZ}')::date` : 'null'} where id = $1`,
    [id],
  );
  await audit(who(req), close ? 'lottery.emergency_close' : 'lottery.emergency_reopen', { id }, undefined, req.cid);
  res.json({ lottery: await lotteryRow(id) });
}));

r.get('/results', h(async (req, res) => {
  const date = req.query.date ? isoDate(req.query.date) : await businessDate();
  const rows = (await q(
    `select l.id, l.name, to_char(l.close_time,'HH24:MI') as close_time, d.b1, d.b2, d.b3
       from lotteries l left join daily_results d on d.lottery_id = l.id and d.business_date = $1 and d.consortium_id = $2
      order by l.sort, l.close_time`,
    [date, req.cid],
  )).rows;
  res.json({ date, results: rows });
}));

/** Guarda el resultado de una lotería para el consorcio del administrador y liquida los tickets. */
const saveResult = (req, date, lotteryId, b1, b2, b3, extra = {}) => saveResultFor(req.cid, who(req), date, lotteryId, b1, b2, b3, extra);

/** Digita/corrige la pizarra de una lotería y liquida todos los tickets de esa fecha. */
r.put('/results', h(async (req, res) => {
  const date = isoDate(req.body.date);
  const lotteryId = str(req.body.lotteryId, 'lotería', { max: 40 });
  const b1 = twoDigits(req.body.b1, '1er premio');
  const b2 = twoDigits(req.body.b2, '2do premio');
  const b3 = twoDigits(req.body.b3, '3er premio');
  const out = await saveResult(req, date, lotteryId, b1, b2, b3);
  res.json({ ok: true, ...out });
}));

// ---------------------------------------------------------------- pizarra automática
const sugRow = (x) => ({ id: Number(x.id), lotteryId: x.lottery_id, b1: x.b1, b2: x.b2, b3: x.b3, method: x.method,
  agree: x.agree, sources: x.sources, sourceUrl: x.source_url, note: x.note, at: x.at });
/** Sugerencias del programa o de la IA que este consorcio todavía no ha aprobado. */
r.get('/results/suggestions', h(async (req, res) => {
  const date = req.query.date ? isoDate(req.query.date) : await businessDate();
  const rows = (await q(
    `select s.*, to_char(s.created_at at time zone $3, 'HH12:MI AM') as at from result_suggestions s
      where s.business_date = $1 and s.status <> 'rejected'
        and not exists (select 1 from daily_results d where d.consortium_id = $2 and d.business_date = s.business_date
                          and d.lottery_id = s.lottery_id and d.b1 is not null)
      order by s.lottery_id, s.method desc`, [date, req.cid, TZ],
  )).rows;
  res.json({ date, suggestions: rows.map(sugRow) });
}));
r.post('/results/suggestions/:id/approve', h(async (req, res) => {
  const sg = (await q('select * from result_suggestions where id = $1', [Number(req.params.id)])).rows[0];
  if (!sg || sg.status === 'rejected') throw notFound('Sugerencia no encontrada');
  const date = sg.business_date.toISOString ? sg.business_date.toISOString().slice(0, 10) : String(sg.business_date);
  const out = await saveResult(req, date, sg.lottery_id, sg.b1, sg.b2, sg.b3, { approvedSuggestion: Number(sg.id), method: sg.method });
  res.json({ ok: true, ...out });
}));

r.get('/auto-results', requireSuper, h(async (_req, res) => {
  const [settings, lots, logs] = await Promise.all([
    getAutoSettings(),
    q(`select id, name, auto_prize, source_name, to_char(lottery_close_today(l, $1),'HH24:MI') as close_today
         from lotteries l where l.active order by l.sort, l.close_time`, [TZ]),
    q(`select g.*, to_char(g.at at time zone $1, 'DD-MM HH12:MI AM') as at_str, l.name as lottery
         from result_fetch_log g left join lotteries l on l.id = g.lottery_id order by g.id desc limit 80`, [TZ]),
  ]);
  const en = await getEnloteriaState();
  res.json({
    settings, hasAiKey: !!process.env.ANTHROPIC_API_KEY,
    enloteria: { hasToken: !!process.env.ENLOTERIA_TOKEN, lastOkAt: en.lastOkAt || null, lastError: en.lastError || null, lastEventAt: en.lastEventAt || null, hasCursor: !!en.cursor,
      unmatched: Object.entries(en.unmatched || {}).map(([name, v]) => ({ name, slug: v.slug || '', at: v.at, ambiguous: v.ambiguous || null })) },
    lotteries: lots.rows.map((l) => ({ id: l.id, name: l.name, auto: l.auto_prize, sourceName: l.source_name || '', closeTime: l.close_today })),
    log: logs.rows.map((g) => ({ at: g.at_str, lottery: g.lottery || '', method: g.method, ok: g.ok, message: g.message })),
  });
}));
r.put('/auto-results', requireSuper, h(async (req, res) => {
  const b = req.body || {};
  if (b.settings) {
    const s = b.settings; const cur = await getAutoSettings();
    const n = (v, name, min, max, def) => (v === undefined ? def : num(v, name, { min, max }));
    const next = {
      apiEnabled: s.apiEnabled === undefined ? cur.apiEnabled : yesNo(s.apiEnabled, true),
      aiEnabled: s.aiEnabled === undefined ? cur.aiEnabled : yesNo(s.aiEnabled, true),
      aiModel: ['claude-haiku-5-5', 'claude-sonnet-5-5'].includes(s.aiModel) ? s.aiModel : cur.aiModel,
      aiAfterMin: n(s.aiAfterMin, 'minutos tras el cierre', 1, 240, cur.aiAfterMin), retryMin: n(s.retryMin, 'reintento', 2, 120, cur.retryMin),
      giveUpMin: n(s.giveUpMin, 'tiempo máximo', 30, 600, cur.giveUpMin), aiMaxPerDay: n(s.aiMaxPerDay, 'intentos de IA', 1, 10, cur.aiMaxPerDay),
      aiSources: cur.aiSources,
    };
    if (s.aiSources !== undefined) {
      if (!Array.isArray(s.aiSources)) throw bad('Páginas de búsqueda inválidas');
      const list = [...new Set(s.aiSources.map(cleanDomain).filter(Boolean))];
      if (!list.length) throw bad('Deje al menos una página para que la IA busque');
      if (list.length > MAX_AI_SOURCES) throw bad(`Máximo ${MAX_AI_SOURCES} páginas`);
      next.aiSources = list;
    }
    await q(`insert into app_settings (key, value) values ('auto_results', $1)
             on conflict (key) do update set value = excluded.value`, [JSON.stringify(next)]);
  }
  if (Array.isArray(b.lotteries)) {
    for (const l of b.lotteries) {
      const u = await q('update lotteries set auto_prize = $2, source_name = $3 where id = $1',
        [String(l.id), yesNo(l.auto, false), l.sourceName ? String(l.sourceName).slice(0, 80) : null]);
      if (!u.rowCount) throw notFound(`Lotería ${l.id} no encontrada`);
    }
  }
  await audit(who(req), 'auto_results.config', { settings: !!b.settings, lotteries: (b.lotteries || []).length }, undefined, req.cid);
  res.json({ ok: true });
}));
/** Asistente de IA (solo consultas). */
const assistantLimiter = rateLimit({ windowMs: 60 * 1000, max: 15, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Demasiadas preguntas seguidas. Espere un minuto.' } });
r.post('/assistant', assistantLimiter, h(async (req, res) => {
  const msgs = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const history = msgs.filter((m) => ['user', 'assistant'].includes(m.role) && String(m.content || '').trim())
    .map((m) => ({ role: m.role, content: String(m.content).slice(0, 2000) }));
  if (!history.length || history[history.length - 1].role !== 'user') throw bad('Escriba su pregunta');
  const st = await getAutoSettings();
  try {
    const reply = await askAssistant(history, { cid: req.cid, isSuper: !!req.admin.is_super, branchBalances }, { model: st.aiModel });
    res.json({ reply });
  } catch (e) { throw bad(e.message); }
}));

/** Actualización de la APK: código que piden las terminales para descargar la versión nueva. */
r.get('/app-update', requireSuper, h(async (_req, res) => {
  const st = { ...APP_UPDATE_DEFAULTS, ...((await q("select value from app_settings where key = 'app_update'")).rows[0]?.value || {}) };
  res.json({ settings: st });
}));
r.put('/app-update', requireSuper, h(async (req, res) => {
  const b = req.body || {};
  const code = String(b.code ?? '').trim();
  if (code && !/^[0-9A-Za-z]{4,20}$/.test(code)) throw bad('El código de actualización debe tener de 4 a 20 letras o números');
  const url = String(b.url || APP_UPDATE_DEFAULTS.url).trim();
  if (!/^https:\/\/[^\s]+$/.test(url)) throw bad('El enlace debe empezar con https://');
  const minVersion = String(b.minVersion ?? '').trim();
  if (minVersion && !/^\d+(\.\d+){0,3}$/.test(minVersion)) throw bad('La versión mínima debe ser como 1.0.50');
  const next = { code, version: String(b.version || '').slice(0, 20), minVersion, url };
  await q(`insert into app_settings (key, value) values ('app_update', $1) on conflict (key) do update set value = excluded.value`, [JSON.stringify(next)]);
  await audit(who(req), 'app_update.config', { version: next.version, minVersion }, undefined, req.cid);
  res.json({ ok: true });
}));

/** WhatsApp del superadministrador. */
r.get('/whatsapp', requireSuper, h(async (_req, res) => {
  res.json({ settings: await waSettings(), configured: waConfigured(),
    hasVerifyToken: !!process.env.WHATSAPP_VERIFY_TOKEN, hasAppSecret: !!process.env.WHATSAPP_APP_SECRET });
}));
r.put('/whatsapp', requireSuper, h(async (req, res) => {
  const b = req.body || {}; const cur = await waSettings();
  const to = b.to !== undefined ? String(b.to).replace(/\D/g, '') : cur.to;
  if (to && !/^\d{10,15}$/.test(to)) throw bad('Número de WhatsApp inválido: use el código del país, por ejemplo 18095551234');
  const next = { ...WA_DEFAULTS, ...cur, to,
    enabled: b.enabled === undefined ? cur.enabled : yesNo(b.enabled, false),
    template: b.template ? String(b.template).replace(/[^a-z0-9_]/g, '').slice(0, 60) || cur.template : cur.template };
  await q(`insert into app_settings (key, value) values ('whatsapp', $1) on conflict (key) do update set value = excluded.value`, [JSON.stringify(next)]);
  await audit(who(req), 'whatsapp.config', { enabled: next.enabled }, undefined, req.cid);
  res.json({ ok: true });
}));
r.post('/whatsapp/test', requireSuper, h(async (_req, res) => {
  const st = await waSettings();
  if (!waConfigured()) throw bad('Faltan WHATSAPP_TOKEN y WHATSAPP_PHONE_ID en Render');
  if (!st.to) throw bad('Escriba el número de WhatsApp');
  try { await waText(st.to, '✅ DObet: prueba de WhatsApp. Aquí le llegarán los resultados para aprobar.'); } catch (e) { throw bad(`WhatsApp respondió: ${e.message}`); }
  res.json({ ok: true });
}));
/** El superadministrador aprueba para todos los consorcios, o rechaza (igual que desde WhatsApp). */
r.post('/results/suggestions/:id/approve-all', requireSuper, h(async (req, res) => {
  const out = await approveSuggestionAll(Number(req.params.id), who(req));
  res.json({ ok: true, done: out.done, failed: out.failed });
}));
r.post('/results/suggestions/:id/reject', requireSuper, h(async (req, res) => {
  await rejectSuggestion(Number(req.params.id), who(req));
  res.json({ ok: true });
}));

/** Borra el registro de intentos de la pizarra automática. */
r.delete('/auto-results/log', requireSuper, h(async (req, res) => {
  const d = await q('delete from result_fetch_log');
  await audit(who(req), 'auto_results.log_clear', { rows: d.rowCount }, undefined, req.cid);
  res.json({ ok: true, deleted: d.rowCount });
}));

/** "Probar ahora": le pide a la IA que busque y dice qué encontraría, sin guardar nada. */
r.post('/auto-results/test', requireSuper, h(async (req, res) => {
  const only = Array.isArray(req.body?.only) && req.body.only.length ? req.body.only.map(String) : null;
  res.json(await runReader({ dryRun: true, only }));
}));
/** "Buscar ahora": hace una vuelta real (guarda sugerencias de las loterías que ya cerraron). */
r.post('/auto-results/run', requireSuper, h(async (_req, res) => {
  res.json(await runReader());
}));

// ---------------------------------------------------------------- monitor
r.get('/monitor', h(async (req, res) => {
  const date = req.query.date ? isoDate(req.query.date) : await businessDate();
  const groupId = req.query.groupId ? Number(req.query.groupId) : null;
  const rows = (await q(
    `select g.id as group_id, g.name as group_name, b.id as banca_id, b.code, b.name,
            coalesce(sum(t.total) filter (where t.status <> 'void'), 0) as sales,
            coalesce(sum(t.prize_total) filter (where t.status <> 'void'), 0) as prizes,
            coalesce(sum(t.prize_total) filter (where t.status = 'paid'), 0) as paid
       from bancas b
       join groups g on g.id = b.group_id
       left join tickets t on t.banca_id = b.id and t.business_date = $1
      where ($2::int is null or g.id = $2) and b.consortium_id = $3
      group by g.id, g.name, b.id, b.code, b.name
      order by g.name, b.code`,
    [date, groupId, req.cid],
  )).rows;
  const totals = rows.reduce((a, x) => ({ sales: a.sales + x.sales, prizes: a.prizes + x.prizes, paid: a.paid + x.paid }), { sales: 0, prizes: 0, paid: 0 });
  res.json({ date, totals: { ...totals, balance: totals.sales - totals.prizes }, bancas: rows.map((x) => ({ ...x, balance: x.sales - x.prizes })) });
}));

r.get('/tickets', h(async (req, res) => {
  const serial = req.query.serial ? String(req.query.serial).slice(0, 40) : null;
  const date = req.query.date ? isoDate(req.query.date) : await businessDate();
  const rows = (await q(
    `select t.serial, t.status, t.total, t.prize_total, t.business_date, b.code as banca_code, tm.name as terminal,
            to_char(t.created_at at time zone '${TZ}','DD-MM-YYYY HH12:MI AM') as printed_at
       from tickets t join bancas b on b.id = t.banca_id join terminals tm on tm.id = t.terminal_id
      where ($1::text is null or t.serial = $1) and ($1::text is not null or t.business_date = $2)
        and ($3::int is null or t.banca_id = $3) and b.consortium_id = $4
      order by t.id desc limit 500`,
    [serial, date, req.query.bancaId ? Number(req.query.bancaId) : null, req.cid],
  )).rows;
  res.json({ tickets: rows });
}));

/** Un ticket por su número (Manejo de Ticket): datos, jugadas y si se puede pagar. */
r.get('/tickets/:serial', h(async (req, res) => {
  const serial = str(req.params.serial, 'ticket', { max: 40 }).toUpperCase();
  const t = (await q(
    `select t.id, t.serial, t.status, t.total, t.prize_total, t.business_date::text as business_date,
            to_char(t.created_at at time zone '${TZ}','DD-MM-YYYY HH12:MI AM') as printed_at,
            to_char(t.voided_at at time zone '${TZ}','DD-MM-YYYY HH12:MI AM') as voided_at,
            to_char(t.paid_at at time zone '${TZ}','DD-MM-YYYY HH12:MI AM') as paid_at,
            b.code as banca_code, b.name as banca_name, tm.name as terminal, tm.cashier,
            g.pay_days,
            (t.business_date + g.pay_days) < (now() at time zone '${TZ}')::date as expired
       from tickets t
       join bancas b on b.id = t.banca_id
       join groups g on g.id = b.group_id
       join terminals tm on tm.id = t.terminal_id
      where t.serial = $1 and b.consortium_id = $2`,
    [serial, req.cid],
  )).rows[0];
  if (!t) throw notFound('Ticket no encontrado');
  const plays = (await q(
    `select l.name as lottery, p.number, p.play_type as type, p.amount, p.prize, p.settled
       from ticket_plays p join lotteries l on l.id = p.lottery_id
      where p.ticket_id = $1 order by p.id`,
    [t.id],
  )).rows;
  const pending = plays.some((p) => !p.settled);
  let verdict;
  if (t.status === 'void') verdict = 'anulado';
  else if (t.status === 'paid') verdict = 'pagado';
  else if (pending) verdict = 'pendiente';
  else if (t.prize_total > 0) verdict = t.pay_days > 0 && t.expired ? 'vencido' : 'ganador';
  else verdict = 'perdedor';
  const { id, expired, ...ticket } = t;
  res.json({ ticket: { ...ticket, verdict }, plays });
}));

r.post('/tickets/:serial/void', h(async (req, res) => {
  const serial = String(req.params.serial).slice(0, 40);
  const row = await tx(async (c) => {
    const tk = (await c.query(
      `select t.id, t.business_date::text as business_date from tickets t join bancas b on b.id = t.banca_id
        where b.consortium_id = $2 and t.serial = $1 and t.status = 'valid' for update of t`,
      [serial, req.cid],
    )).rows[0];
    if (!tk) throw bad('El ticket no existe o ya no está vigente');
    // Nadie anula un ticket cuando alguna de sus loterías ya cerró (tampoco desde el panel)
    if (tk.business_date.slice(0, 10) !== String(await businessDate(c)).slice(0, 10)) throw bad('No se puede anular: el ticket es de otro día');
    const closed = (await c.query(
      `select l.name from ticket_plays p join lotteries l on l.id = p.lottery_id or l.id = p.lottery2_id
        where p.ticket_id = $1 and not lottery_open_now(l, $2) limit 1`,
      [tk.id, TZ],
    )).rows[0];
    if (closed) throw bad(`No se puede anular: ${closed.name} ya cerró`);
    return (await c.query("update tickets set status = 'void', voided_at = now() where id = $1 returning id", [tk.id])).rows[0];
  });
  await audit(who(req), 'ticket.void_admin', { serial: req.params.serial }, undefined, req.cid);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- cobradores y movimientos
r.get('/collectors', h(async (req, res) => {
  res.json({ collectors: (await q(
    `select c.id, c.name, c.phone, c.username, c.active, c.route_id, r.name as route_name
       from collectors c left join routes r on r.id = c.route_id where c.consortium_id = $1 and c.kind = 'custodio' order by c.name`,
    [req.cid],
  )).rows });
}));

r.post('/collectors', h(async (req, res) => {
  const pin = req.body.pin ? str(req.body.pin, 'PIN', { min: 4, max: 20 }) : randomDigits(6);
  const username = req.body.username
    ? str(req.body.username, 'usuario', { min: 3, max: 40 }).toLowerCase()
    : `cob${randomDigits(5)}`;
  const row = (await q(
    `insert into collectors (name, phone, route_id, username, pin_hash, token, consortium_id) values ($1,$2,$3,$4,$5,$6,$7)
     returning id, name, username`,
    [
      str(req.body.name, 'nombre', { max: 100 }), req.body.phone ? str(req.body.phone, 'teléfono', { max: 40 }) : null,
      await ownOpt('routes', req.body.routeId, req.cid),
      username, await hash(pin),
      req.body.token ? String(req.body.token).replace(/\D/g, '').slice(0, 5) : null, req.cid,
    ],
  )).rows[0];
  await audit(who(req), 'collector.create', { id: row.id }, undefined, req.cid);
  res.status(201).json({ collector: row, initialPin: pin });
}));

r.put('/collectors/:id', h(async (req, res) => {
  const data = {};
  if (req.body.name !== undefined) data.name = str(req.body.name, 'nombre', { max: 100 });
  if (req.body.phone !== undefined) data.phone = req.body.phone ? String(req.body.phone).slice(0, 40) : null;
  if (req.body.routeId !== undefined) data.route_id = await ownOpt('routes', req.body.routeId, req.cid);
  if (req.body.active !== undefined) data.active = bool(req.body.active);
  if (req.body.token !== undefined) data.token = String(req.body.token).replace(/\D/g, '').slice(0, 5) || null;
  let newPin = null;
  if (req.body.resetPin) {
    newPin = randomDigits(6);
    data.pin_hash = await hash(newPin);
    data.failed_attempts = 0;
    data.locked_until = null;
    data.tokens_valid_after = new Date();
  }
  const s = updateSql('collectors', await own('collectors', req.params.id, req.cid), data);
  const row = (await q(s.text, s.values)).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'collector.update', { id: row.id, fields: Object.keys(data) }, undefined, req.cid);
  res.json({ ok: true, ...(newPin ? { newPin } : {}) });
}));

r.get('/moves', h(async (req, res) => {
  const date = req.query.date ? isoDate(req.query.date) : await businessDate();
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : null;
  const rows = (await q(
    `select m.id, m.business_date, m.action, m.amount, m.status, m.note, c.name as collector,
            b.code as banca_code, b.name as banca_name,
            to_char(m.created_at at time zone '${TZ}','HH12:MI AM') as at
       from collector_moves m left join collectors c on c.id = m.collector_id left join bancas b on b.id = m.banca_id
      where m.business_date = $1 and ($2::text is null or m.status = $2) and coalesce(c.consortium_id, b.consortium_id) = $3
      order by m.id desc`,
    [date, status, req.cid],
  )).rows;
  res.json({ date, moves: rows });
}));

async function decideMove(req, res, status) {
  const row = (await q(
    `update collector_moves set status = $2, decided_by = $3, decided_at = now()
      where id = $1 and status = 'pending' returning id`,
    [await own('moves', req.params.id, req.cid), status, req.admin.username],
  )).rows[0];
  if (!row) throw bad('El movimiento no existe o ya fue resuelto');
  await audit(who(req), `move.${status}`, { id: row.id }, undefined, req.cid);
  res.json({ ok: true });
}
r.post('/moves/:id/approve', h((req, res) => decideMove(req, res, 'approved')));
r.post('/moves/:id/reject', h((req, res) => decideMove(req, res, 'rejected')));


const MOVE_ACTION = (label) => {
  if (label === 'Cobro Terminal') return 'cobro';
  if (label === 'Gasto') return 'gasto';
  return 'entrega';
};

r.post('/moves', h(async (req, res) => {
  const list = Array.isArray(req.body.moves) ? req.body.moves : [req.body];
  if (!list.length || list.length > 200) throw bad('Lista de movimientos inválida');
  const ids = await tx(async (c) => {
    const out = [];
    for (const m of list) {
      const label = str(m.label, 'acción', { max: 80 });
      const action = MOVE_ACTION(label);
      const amount = num(m.amount, 'monto', { min: 0.01, max: 1e9 });
      const date = m.date ? isoDate(m.date) : await businessDate(c);
      const status = ['pending', 'approved'].includes(m.status) ? m.status : (action === 'gasto' ? 'pending' : 'approved');
      const row = (await c.query(
        `insert into collector_moves (business_date, collector_id, banca_id, action, amount, note, status, label, decided_by, decided_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8, $9, $10) returning id`,
        [date, await own('collectors', num(m.collectorId, 'cobrador', { min: 1 }), req.cid, c), await ownOpt('bancas', m.bancaId, req.cid, c), action, amount,
          m.note ? String(m.note).slice(0, 200) : null, status, label,
          status === 'approved' ? req.admin.username : null, status === 'approved' ? new Date() : null],
      )).rows[0];
      out.push(row.id);
    }
    await audit(who(req), 'move.admin_create', { ids: out }, c, req.cid);
    return out;
  });
  res.status(201).json({ ids });
}));

r.delete('/moves/:id', h(async (req, res) => {
  const row = (await q('delete from collector_moves where id = $1 returning id', [await own('moves', req.params.id, req.cid)])).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'move.delete', { id: row.id }, undefined, req.cid);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- instantánea completa para el panel
const PLAY_LABEL = { quiniela: 'Quiniela', pale: 'Palé', tripleta: 'Tripleta' };
const MOVE_STATUS = { approved: 'Aprobado', pending: 'Pendiente', rejected: 'Rechazado' };
const PRINTER_LABEL = { bt58: 'Térmica Bluetooth 58mm', bt80: 'Térmica Bluetooth 80mm', sunmi: 'Sunmi InnerPrinter' };
const dmy = (iso) => `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}`;
const hhmm12 = (t) => {
  const [h24, m] = String(t).split(':').map(Number);
  const ap = h24 >= 12 ? 'PM' : 'AM';
  return `${String(h24 % 12 || 12).padStart(2, '0')}:${String(m).padStart(2, '0')}${ap}`;
};

/** Jugadas de un día para el Monitor (mismo formato que los tickets del snapshot). */
r.get('/monitor/tickets', h(async (req, res) => {
  const date = req.query.date ? isoDate(req.query.date, 'fecha') : await businessDate();
  const rows = (await q(
    `select t.serial, t.status, t.banca_id, p.lottery_id, p.number, p.play_type, p.amount, p.prize,
            to_char(t.created_at at time zone $3, 'HH12:MI AM') as at, b.code as banca_code, l.name as lottery_name
       from tickets t join ticket_plays p on p.ticket_id = t.id join bancas b on b.id = t.banca_id join lotteries l on l.id = p.lottery_id
      where t.business_date = $1 and b.consortium_id = $2
      order by t.id desc, p.id limit 30000`, [date, req.cid, TZ],
  )).rows;
  const LBL = { quiniela: 'Quiniela', pale: 'Palé', tripleta: 'Tripleta' };
  res.json({ date, tickets: rows.map((p) => ({
    serial: p.serial, isYesterday: false, bancaId: String(p.banca_id), bancaCode: p.banca_code,
    lotteryId: p.lottery_id, lotteryName: p.lottery_name, number: p.number, type: LBL[p.play_type] || p.play_type,
    amount: Number(p.amount), won: p.status === 'void' ? 0 : Number(p.prize),
    status: p.status === 'void' ? 'Anulado' : p.status === 'paid' ? 'Pagado' : 'Válido', time: p.at,
  })) });
}));

r.get('/snapshot', h(async (req, res) => {
  const cid = req.cid;
  const dates = (await q(
    `select (now() at time zone $1)::date as today, ((now() at time zone $1)::date - 1) as yesterday,
            ((now() at time zone $1)::date - 7) as week_ago, ((now() at time zone $1)::date - 30) as month_ago`,
    [TZ],
  )).rows[0];

  const [groups, routes, bancas, terms, lots, results, plays, cols, moves] = await Promise.all([
    q('select * from groups where consortium_id = $1 order by id desc', [cid]),
    q(`select r.*, (select string_agg(c.name, ', ') from collectors c where c.route_id = r.id) as collectors
         from routes r join groups g on g.id = r.group_id where g.consortium_id = $1 order by r.id desc`, [cid]),
    q('select * from bancas where consortium_id = $1 order by id desc', [cid]),
    q(`select t.*, (t.last_login at time zone $1)::date = (now() at time zone $1)::date as logged_today,
              to_char(t.last_login at time zone $1, 'HH12:MI:SS AM') as login_str
         from terminals t join bancas b on b.id = t.banca_id where b.consortium_id = $2 order by t.id desc`, [TZ, cid]),
    q(`select ${LOTTERY_COLS} from lotteries l order by l.sort, l.close_time`),
    q('select business_date::text as d, lottery_id, b1, b2, b3 from daily_results where business_date >= $1 and consortium_id = $2', [dates.week_ago, cid]),
    q(`select t.serial, t.status, t.business_date::text as d, t.banca_id, t.terminal_id,
              to_char(t.created_at at time zone $3, 'HH12:MI AM') as at,
              p.lottery_id, p.number, p.play_type, p.amount, p.prize
         from tickets t join ticket_plays p on p.ticket_id = t.id join bancas b on b.id = t.banca_id
        where t.business_date in ($1, $2) and b.consortium_id = $4
        order by t.id desc, p.id limit 20000`, [dates.today, dates.yesterday, TZ, cid]),
    q(`select c.*, r.name as route_name from collectors c left join routes r on r.id = c.route_id
        where c.consortium_id = $1 and c.kind = 'custodio' order by c.id desc`, [cid]),
    q(`select m.*, to_char(m.created_at at time zone $2,'HH12:MI AM') as at
         from collector_moves m left join collectors c on c.id = m.collector_id left join bancas b on b.id = m.banca_id
        where m.business_date >= $1 and coalesce(c.consortium_id, b.consortium_id) = $3 order by m.id desc limit 3000`, [dates.month_ago, TZ, cid]),
  ]);

  const bancaById = new Map(bancas.rows.map((b) => [b.id, b]));
  const termById = new Map(terms.rows.map((t) => [t.id, t]));
  const colById = new Map(cols.rows.map((c) => [c.id, c]));
  const lotById = new Map(lots.rows.map((l) => [l.id, l]));
  const termPageId = (t) => {
    const b = bancaById.get(t.banca_id);
    return `TRM-${b ? b.code : t.banca_id}${t.terminal_no > 1 ? `-${t.terminal_no}` : ''}`;
  };

  const [limitList, kRow] = await Promise.all([
    q('select id, name from limit_profiles order by name'),
    q('select limit_profile_id from consortiums where id = $1', [cid]),
  ]);
  const out = {
    today: dates.today,
    limitProfiles: limitList.rows.map((x) => ({ id: String(x.id), name: x.name })),
    commissionProfiles: (await q('select id, name from commission_profiles order by name')).rows.map((x) => ({ id: String(x.id), name: x.name })),
    payoutProfiles: (await q('select id, name from payout_profiles order by name')).rows.map((x) => ({ id: String(x.id), name: x.name })),
    consortiumLimitProfileId: kRow.rows[0]?.limit_profile_id ? String(kRow.rows[0].limit_profile_id) : '',
    yesterday: dates.yesterday,
    groups: groups.rows.map((g) => {
      const c = g.config || {};
      const same = (a, b2) => Number(a) === Number(b2);
      const profile = same(g.pay_q1, 70) && same(g.pay_q2, 10) && same(g.pay_q3, 5) ? '70-10-5 Pale 1,000' : '60-8-4 Pale 1,000';
      return {
        ...c,
        id: String(g.id),
        name: g.name,
        manager: g.manager || '',
        phone: g.phone || '',
        user: c.user || '',
        commRule: c.commRule || `${Number(g.commission_pct)}% COMISION`,
        payoutProfile: [g.pay_q1, g.pay_q2, g.pay_q3].every((v, i) => same(v, [60, 8, 4][i]) || same(v, [70, 10, 5][i])) ? profile : `${g.pay_q1}-${g.pay_q2}-${g.pay_q3} Pale ${Number(g.pay_pale).toLocaleString('en-US')}`,
        controlPago: g.pay_scope === 'banca' ? 'Dentro Banca' : 'Cualquier Banca',
        limitProfileId: g.limit_profile_id ? String(g.limit_profile_id) : '',
        commissionProfileId: g.commission_profile_id ? String(g.commission_profile_id) : '',
        payoutProfileId: g.payout_profile_id ? String(g.payout_profile_id) : '',
        voidMinutes: g.void_minutes,
        payDays: g.pay_days,
        status: g.active ? 'Activo' : 'Inactivo',
        adminSucursalesEnabled: c.adminSucursalesEnabled !== false,
      };
    }),
    routes: routes.rows.map((r2) => ({
      id: String(r2.id), name: r2.name, groupId: String(r2.group_id), days: r2.days,
      collector: r2.collector_name || r2.collectors || '—',
    })),
    bancas: bancas.rows.map((b) => {
      const t1 = terms.rows.find((t) => t.banca_id === b.id);
      return {
        id: String(b.id), code: b.code, name: b.name, groupId: String(b.group_id),
        routeId: b.route_id ? String(b.route_id) : '', dailyLimit: Number(b.daily_limit),
        posUser: t1 ? t1.cashier : b.code, posPass: '••••••', active: b.active,
        extraConfig: b.config || {},
        limitProfileId: b.limit_profile_id ? String(b.limit_profile_id) : '',
        commissionProfileId: b.commission_profile_id ? String(b.commission_profile_id) : '',
        payoutProfileId: b.payout_profile_id ? String(b.payout_profile_id) : '',
      };
    }),
    terminals: terms.rows.map((t) => {
      const b = bancaById.get(t.banca_id) || {};
      const cfg = t.config || {};
      const perms = t.perms || {};
      return {
        id: termPageId(t), sid: t.id, bancaId: String(t.banca_id), name: t.name, cashier: t.cashier, password: '',
        pairCode: t.pair_code || (t.device_id ? 'ENLAZADO' : t.device_auth ? `AUTORIZADO ${t.device_auth}` : 'SIN AUTORIZAR'), rawPair: t.pair_code || '', bound: !!t.device_id,
        deviceAuth: t.device_auth || '',
        online: t.active && b.active !== false,
        hasLoggedInToday: !!t.logged_today, loginTimeStr: t.logged_today ? t.login_str : null,
        lastPingTs: t.last_ping ? new Date(t.last_ping).getTime() : null,
        perms: { ...(cfg.perms || {}), voidPos: perms.void !== false, payPrize: perms.pay !== false },
        extraConfig: {
          ...cfg, perms: undefined, terminalNo: String(t.terminal_no),
          hdr1: b.header1 || '', hdr2: b.header2 || '', address: b.address || '', phone: b.phone || '', footer: b.footer || '',
          printerType: PRINTER_LABEL[t.printer_type] || 'Utilizar la de la banca',
        },
      };
    }),
    lotteries: lots.rows.map((l) => ({
      id: l.id, name: l.name, closeTime: hhmm12(l.close_today), open: l.open_now,
      abbr: l.abbr, sort: l.sort, active: l.active, productUnique: l.product_unique, lotteryType: l.lottery_type,
      allowEmergency: l.allow_emergency, autoPrize: l.auto_prize, openTime: l.open_time, maxCloseTime: l.max_close_time,
      baseCloseTime: l.close_time, schedule: l.schedule, playsToday: l.plays_today, emergencyToday: l.emergency_today,
    })),
    dailyResults: {},
    tickets: plays.rows.map((p) => {
      const t = termById.get(p.terminal_id);
      const b = bancaById.get(p.banca_id);
      const lot = lotById.get(p.lottery_id);
      return {
        serial: p.serial, isYesterday: p.d === dates.yesterday,
        terminalId: t ? termPageId(t) : '', terminalName: t ? t.name : '', bancaId: String(p.banca_id),
        lotteryId: p.lottery_id, lotteryName: lot ? lot.name : p.lottery_id,
        number: p.number, type: PLAY_LABEL[p.play_type] || p.play_type, amount: p.amount,
        won: p.status === 'void' ? 0 : p.prize,
        status: p.status === 'void' ? 'Anulado' : p.status === 'paid' ? 'Pagado' : 'Válido', time: p.at,
        bancaCode: b ? b.code : '',
      };
    }),
    cobradores: cols.rows.map((c) => ({
      id: String(c.id), name: c.name, routeId: c.route_id ? String(c.route_id) : '', phone: c.phone || '',
      dailyToken: c.token || '—', username: c.username, active: c.active,
    })),
    cobradorMoves: moves.rows.map((m) => {
      const c = colById.get(m.collector_id);
      const b = m.banca_id ? bancaById.get(m.banca_id) : null;
      const label = m.label || (m.action === 'cobro' ? 'Cobro Terminal' : m.action === 'gasto' ? 'Gasto' : 'Entrega Custodio');
      return {
        id: String(m.id), date: dmy(m.business_date), time: m.at, cobrador: c ? c.name : (m.terminal_id ? 'Banca (POS)' : '?'), token: c && c.token ? c.token : '',
        action: label, bancaId: m.banca_id ? String(m.banca_id) : '', banca: b ? `${b.code} - ${b.name}` : 'General',
        amount: m.amount, status: MOVE_STATUS[m.status] || m.status,
      };
    }),
  };
  const sug = (await q(
    `select s.*, to_char(s.created_at at time zone $3, 'HH12:MI AM') as at from result_suggestions s
      where s.business_date = $1 and s.status <> 'rejected' and not exists (select 1 from daily_results d where d.consortium_id = $2
            and d.business_date = s.business_date and d.lottery_id = s.lottery_id and d.b1 is not null)`, [dates.today, cid, TZ],
  )).rows;
  out.resultSuggestions = sug.map(sugRow);
  for (const d of results.rows) {
    const k = dmy(d.d);
    (out.dailyResults[k] ||= {})[d.lottery_id] = { b1: d.b1 || '', b2: d.b2 || '', b3: d.b3 || '' };
  }
  res.json(out);
}));

r.get('/audit', h(async (req, res) => {
  res.json({ log: (await q(
    'select id, actor, action, detail, created_at from audit_log where consortium_id = $1 order by id desc limit 200',
    [req.cid],
  )).rows });
}));

// ---------------------------------------------------------------- límites de venta
const LIMIT_TYPES = ['quiniela', 'pale', 'super_pale', 'tripleta'];

/** Lista de registros de límites (todos los administradores la ven para asignarla a sus grupos). */
r.get('/limits', h(async (req, res) => {
  res.json({ limits: (await q(
    `select lp.id, lp.name, lp.comment,
            (select count(*)::int from groups g where g.limit_profile_id = lp.id and g.consortium_id = $1) as groups,
            (select count(*)::int from bancas b where b.limit_profile_id = lp.id and b.consortium_id = $1) as bancas,
            (select count(*)::int from consortiums k where k.limit_profile_id = lp.id) as consortiums
       from limit_profiles lp order by lp.name`,
    [req.cid],
  )).rows });
}));

// ------------------------------------------------------------------ aviso cerca del tope
// Números que hoy ya llegaron al 90 % (o más) de su límite. Usa la misma regla que la venta
// en el POS: registro de la banca → del grupo → del consorcio; tope por banca o compartido.
const LIM_LABEL = { quiniela: 'Quiniela', pale: 'Palé', super_pale: 'Super Palé', tripleta: 'Tripleta' };
const limNorm = (n) => (n.length <= 2 ? n : n.match(/../g).sort().join(''));
r.get('/limit-alerts', h(async (req, res) => {
  const cid = req.cid;
  const pct = Math.min(100, Math.max(1, Number(req.query.pct) || 90));
  const date = await businessDate();
  const bancas = (await q(
    `select b.id, b.code, b.name, b.group_id, g.name as group_name,
            b.limit_profile_id as bp, g.limit_profile_id as gp, k.limit_profile_id as kp,
            b.config->>'limitBanca' as b_mode, g.config->>'limitBanca' as g_mode,
            extract(dow from $2::date)::int as dow
       from bancas b join groups g on g.id = b.group_id join consortiums k on k.id = b.consortium_id
      where b.consortium_id = $1 and b.active`, [cid, date],
  )).rows;
  // unidades de tope: (registro, dónde se cuenta)
  const units = new Map();
  for (const b of bancas) {
    const profile = b.bp || b.gp || b.kp;
    if (!profile) continue;
    const perBanca = b.b_mode === 'Aplicar' || (b.b_mode !== 'No aplicar' && b.g_mode === 'Aplicar');
    const scope = perBanca ? 'banca' : (b.bp || b.gp) ? 'group' : 'consortium';
    const scopeId = scope === 'banca' ? b.id : scope === 'group' ? b.group_id : cid;
    const label = scope === 'banca' ? `Banca ${b.code} - ${b.name}` : scope === 'group' ? `Grupo ${b.group_name}` : 'Todo el consorcio';
    units.set(`${profile}|${scope}|${scopeId}`, { profile, scope, scopeId, label, dow: b.dow });
  }
  if (!units.size) return res.json({ date, pct, alerts: [], configured: false });

  const profiles = [...new Set([...units.values()].map((u) => u.profile))];
  const dow = bancas[0].dow;
  const lim = new Map();
  for (const v of (await q(
    `select profile_id, lottery_id, play_type, amount from limit_values
      where profile_id = any($1::int[]) and dow = $2 and amount > 0`, [profiles, dow],
  )).rows) lim.set(`${v.profile_id}|${v.lottery_id}|${v.play_type}`, Number(v.amount));

  // lo vendido hoy por banca (después se suma por grupo o consorcio)
  const sold = (await q(
    `select tk.banca_id, bb.group_id, p.lottery_id, l.name as lottery, p.play_type, p.number, sum(p.amount) as s
       from (select ticket_id, lottery_id, play_type, number, amount from ticket_plays
             union all
             select ticket_id, lottery2_id, play_type, number, amount from ticket_plays where lottery2_id is not null) p
       join tickets tk on tk.id = p.ticket_id join bancas bb on bb.id = tk.banca_id
       join lotteries l on l.id = p.lottery_id
      where bb.consortium_id = $1 and tk.business_date = $2 and tk.status <> 'void'
      group by 1, 2, 3, 4, 5, 6`, [cid, date],
  )).rows;
  const alerts = [];
  for (const u of units.values()) {
    const acc = new Map();
    for (const x of sold) {
      if (u.scope === 'banca' && x.banca_id !== u.scopeId) continue;
      if (u.scope === 'group' && x.group_id !== u.scopeId) continue;
      const limit = lim.get(`${u.profile}|${x.lottery_id}|${x.play_type}`);
      if (!limit) continue;
      const k = `${x.lottery_id}|${x.play_type}|${limNorm(x.number)}`;
      const a = acc.get(k) || { lotteryId: x.lottery_id, lottery: x.lottery, type: x.play_type, number: x.number, sold: 0, limit };
      a.sold += Number(x.s);
      acc.set(k, a);
    }
    for (const a of acc.values()) {
      const p = (a.sold / a.limit) * 100;
      if (p + 1e-9 < pct) continue;
      alerts.push({
        lottery: a.lottery, type: LIM_LABEL[a.type] || a.type, number: a.number.match(/../g).join('-'),
        sold: Math.round(a.sold * 100) / 100, limit: a.limit,
        left: Math.max(0, Math.round((a.limit - a.sold) * 100) / 100),
        pct: Math.min(100, Math.round(p)), full: a.sold + 1e-9 >= a.limit, where: u.label,
      });
    }
  }
  alerts.sort((x, y) => y.pct - x.pct || y.sold - x.sold);
  res.json({ date, pct, alerts: alerts.slice(0, 200), configured: true });
}));

r.get('/limits/:id', h(async (req, res) => {
  const id = Number(req.params.id);
  const p = (await q('select id, name, comment from limit_profiles where id = $1', [id])).rows[0];
  if (!p) throw notFound();
  const values = (await q(
    'select play_type as type, lottery_id as "lotteryId", dow, amount from limit_values where profile_id = $1', [id],
  )).rows;
  res.json({ limit: p, values });
}));

function limitPayload(b) {
  const name = str(b.name, 'descripción', { max: 80 });
  const comment = b.comment ? String(b.comment).slice(0, 500) : '';
  const values = [];
  if (b.values !== undefined) {
    if (!Array.isArray(b.values) || b.values.length > 20000) throw bad('Valores inválidos');
    for (const v of b.values) {
      if (!LIMIT_TYPES.includes(v?.type)) throw bad('Tipo de jugada inválido');
      const dow = Number(v.dow);
      if (!Number.isInteger(dow) || dow < 0 || dow > 6) throw bad('Día inválido');
      if (v.amount === '' || v.amount === null || v.amount === undefined) continue; // vacío = sin límite
      const amount = num(v.amount, 'monto', { min: 0, max: 1e9 });
      values.push([v.type, str(v.lotteryId, 'lotería', { max: 40 }), dow, amount]);
    }
  }
  return { name, comment, values: b.values === undefined ? null : values };
}

async function saveLimitValues(c, id, values) {
  await c.query('delete from limit_values where profile_id = $1', [id]);
  if (!values.length) return;
  await c.query(
    `insert into limit_values (profile_id, play_type, lottery_id, dow, amount)
     select $1, x.t, x.l, x.d, x.a
       from unnest($2::text[], $3::text[], $4::int[], $5::numeric[]) as x(t, l, d, a)
      where exists (select 1 from lotteries where id = x.l)`,
    [id, values.map((v) => v[0]), values.map((v) => v[1]), values.map((v) => v[2]), values.map((v) => v[3])],
  );
}

r.post('/limits', requireSuper, h(async (req, res) => {
  const d = limitPayload(req.body);
  const out = await tx(async (c) => {
    const row = (await c.query(
      'insert into limit_profiles (name, comment) values ($1,$2) returning id, name, comment', [d.name, d.comment],
    )).rows[0];
    await saveLimitValues(c, row.id, d.values || []);
    await audit(who(req), 'limits.create', { id: row.id, name: d.name }, c, req.cid);
    return row;
  });
  res.status(201).json({ limit: out });
}));

r.put('/limits/:id', requireSuper, h(async (req, res) => {
  const id = Number(req.params.id);
  const d = limitPayload(req.body);
  const out = await tx(async (c) => {
    const row = (await c.query(
      'update limit_profiles set name = $2, comment = $3 where id = $1 returning id, name, comment', [id, d.name, d.comment],
    )).rows[0];
    if (!row) throw notFound();
    if (d.values) await saveLimitValues(c, id, d.values);
    await audit(who(req), 'limits.update', { id }, c, req.cid);
    return row;
  });
  res.json({ limit: out });
}));

r.delete('/limits/:id', requireSuper, h(async (req, res) => {
  const row = (await q('delete from limit_profiles where id = $1 returning id', [Number(req.params.id)])).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'limits.delete', { id: row.id }, undefined, req.cid);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- comisiones y pagos (registros)
const PLAY_TYPES = ['quiniela', 'pale', 'super_pale', 'tripleta'];

function profileHeader(b) {
  return {
    name: str(b.name, 'descripción', { max: 80 }),
    comment: b.comment ? String(b.comment).slice(0, 500) : '',
  };
}
function valuesList(b, map) {
  if (b.values === undefined) return null;
  if (!Array.isArray(b.values) || b.values.length > 5000) throw bad('Valores inválidos');
  return b.values.map((v) => {
    if (!PLAY_TYPES.includes(v?.type)) throw bad('Tipo de jugada inválido');
    return map(v, str(v.lotteryId, 'lotería', { max: 40 }));
  }).filter(Boolean);
}

// ---- Comisiones
r.get('/commissions', h(async (req, res) => {
  res.json({ commissions: (await q(
    `select cp.id, cp.name, cp.comment,
            (select count(*)::int from groups g where g.commission_profile_id = cp.id and g.consortium_id = $1) as groups,
            (select count(*)::int from bancas b where b.commission_profile_id = cp.id and b.consortium_id = $1) as bancas
       from commission_profiles cp order by cp.name`, [req.cid],
  )).rows });
}));
r.get('/commissions/:id', h(async (req, res) => {
  const p = (await q('select id, name, comment from commission_profiles where id = $1', [Number(req.params.id)])).rows[0];
  if (!p) throw notFound();
  const values = (await q('select play_type as type, lottery_id as "lotteryId", pct from commission_values where profile_id = $1', [p.id])).rows;
  res.json({ commission: p, values });
}));
async function saveCommission(req, id) {
  const hd = profileHeader(req.body);
  const vals = valuesList(req.body, (v, lot) => {
    if (v.pct === '' || v.pct === null || v.pct === undefined) return null;
    return [v.type, lot, num(v.pct, 'porcentaje', { min: 0, max: 100 })];
  });
  return tx(async (c) => {
    const row = id
      ? (await c.query('update commission_profiles set name = $2, comment = $3 where id = $1 returning id, name, comment', [id, hd.name, hd.comment])).rows[0]
      : (await c.query('insert into commission_profiles (name, comment) values ($1,$2) returning id, name, comment', [hd.name, hd.comment])).rows[0];
    if (!row) throw notFound();
    if (vals) {
      await c.query('delete from commission_values where profile_id = $1', [row.id]);
      if (vals.length) {
        await c.query(
          `insert into commission_values (profile_id, play_type, lottery_id, pct)
           select $1, x.t, x.l, x.p from unnest($2::text[], $3::text[], $4::numeric[]) as x(t, l, p)
            where exists (select 1 from lotteries where id = x.l)`,
          [row.id, vals.map((v) => v[0]), vals.map((v) => v[1]), vals.map((v) => v[2])],
        );
      }
    }
    await audit(who(req), id ? 'commission.update' : 'commission.create', { id: row.id }, c, req.cid);
    return row;
  });
}
r.post('/commissions', requireSuper, h(async (req, res) => res.status(201).json({ commission: await saveCommission(req) })));
r.put('/commissions/:id', requireSuper, h(async (req, res) => res.json({ commission: await saveCommission(req, Number(req.params.id)) })));
r.delete('/commissions/:id', requireSuper, h(async (req, res) => {
  const row = (await q('delete from commission_profiles where id = $1 returning id', [Number(req.params.id)])).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'commission.delete', { id: row.id }, undefined, req.cid);
  res.json({ ok: true });
}));

// ---- Pagos
r.get('/payouts', h(async (req, res) => {
  res.json({ payouts: (await q(
    `select pp.id, pp.name, pp.comment,
            (select count(*)::int from groups g where g.payout_profile_id = pp.id and g.consortium_id = $1) as groups,
            (select count(*)::int from bancas b where b.payout_profile_id = pp.id and b.consortium_id = $1) as bancas
       from payout_profiles pp order by pp.name`, [req.cid],
  )).rows });
}));
r.get('/payouts/:id', h(async (req, res) => {
  const p = (await q(
    `select id, name, comment, commission_profile_id as "commissionProfileId",
            sup_commission_profile_id as "supCommissionProfileId"
       from payout_profiles where id = $1`, [Number(req.params.id)],
  )).rows[0];
  if (!p) throw notFound();
  const values = (await q(
    'select play_type as type, lottery_id as "lotteryId", v1, v2, v3, v4 from payout_values where profile_id = $1', [p.id],
  )).rows;
  res.json({ payout: p, values });
}));
async function savePayout(req, id) {
  const hd = profileHeader(req.body);
  const ref = async (v) => {
    if (!v) return null;
    const n = num(v, 'comisión', { min: 1 });
    if (!(await q('select 1 from commission_profiles where id = $1', [n])).rows[0]) throw bad('Registro de comisión no existe');
    return n;
  };
  const comm = await ref(req.body.commissionProfileId);
  const sup = await ref(req.body.supCommissionProfileId);
  const vals = valuesList(req.body, (v, lot) => {
    const f = (x, name) => num(x === '' || x === null || x === undefined ? 0 : x, name, { min: 0, max: 1e7 });
    return [v.type, lot, f(v.v1, 'pago'), f(v.v2, 'pago'), f(v.v3, 'pago'), f(v.v4, 'pago')];
  });
  return tx(async (c) => {
    const row = id
      ? (await c.query(
        `update payout_profiles set name = $2, comment = $3, commission_profile_id = $4, sup_commission_profile_id = $5
          where id = $1 returning id, name, comment`, [id, hd.name, hd.comment, comm, sup])).rows[0]
      : (await c.query(
        `insert into payout_profiles (name, comment, commission_profile_id, sup_commission_profile_id)
         values ($1,$2,$3,$4) returning id, name, comment`, [hd.name, hd.comment, comm, sup])).rows[0];
    if (!row) throw notFound();
    if (vals) {
      await c.query('delete from payout_values where profile_id = $1', [row.id]);
      if (vals.length) {
        await c.query(
          `insert into payout_values (profile_id, play_type, lottery_id, v1, v2, v3, v4)
           select $1, x.t, x.l, x.a, x.b, x.c, x.d
             from unnest($2::text[], $3::text[], $4::numeric[], $5::numeric[], $6::numeric[], $7::numeric[]) as x(t, l, a, b, c, d)
            where exists (select 1 from lotteries where id = x.l)`,
          [row.id, ...[0, 1, 2, 3, 4, 5].map((i) => vals.map((v) => v[i]))],
        );
      }
    }
    await audit(who(req), id ? 'payout.update' : 'payout.create', { id: row.id }, c, req.cid);
    return row;
  });
}
r.post('/payouts', requireSuper, h(async (req, res) => res.status(201).json({ payout: await savePayout(req) })));
r.put('/payouts/:id', requireSuper, h(async (req, res) => res.json({ payout: await savePayout(req, Number(req.params.id)) })));
r.delete('/payouts/:id', requireSuper, h(async (req, res) => {
  const row = (await q('delete from payout_profiles where id = $1 returning id', [Number(req.params.id)])).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'payout.delete', { id: row.id }, undefined, req.cid);
  res.json({ ok: true });
}));

/** Grupos y bancas (del consorcio) que usan este registro de pagos. */
r.get('/payouts/:id/usage', h(async (req, res) => {
  const id = Number(req.params.id);
  const [groups, bancas] = await Promise.all([
    q('select id, name from groups where payout_profile_id = $1 and consortium_id = $2 order by name', [id, req.cid]),
    q('select id, code, name from bancas where payout_profile_id = $1 and consortium_id = $2 order by code', [id, req.cid]),
  ]);
  res.json({ groups: groups.rows, bancas: bancas.rows });
}));

/** Asignar: deja este registro exactamente en los grupos y bancas indicados (del consorcio). */
r.put('/payouts/:id/assign', h(async (req, res) => {
  const id = Number(req.params.id);
  if (!(await q('select 1 from payout_profiles where id = $1', [id])).rows[0]) throw notFound();
  const ids = (v) => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);
  const groupIds = ids(req.body.groupIds);
  const bancaIds = ids(req.body.bancaIds);
  await tx(async (c) => {
    await c.query(
      `update groups set payout_profile_id = case when id = any($2::int[]) then $1 else null end
        where consortium_id = $3 and (payout_profile_id = $1 or id = any($2::int[]))`, [id, groupIds, req.cid],
    );
    await c.query(
      `update bancas set payout_profile_id = case when id = any($2::int[]) then $1 else null end
        where consortium_id = $3 and (payout_profile_id = $1 or id = any($2::int[]))`, [id, bancaIds, req.cid],
    );
    await audit(who(req), 'payout.assign', { id, groups: groupIds.length, bancas: bancaIds.length }, c, req.cid);
  });
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- reportes
/**
 * Reporte de Resumen de Ventas: por banca, entre dos fechas (fecha de negocio).
 *  Venta      = venta bruta de las terminales (sin tickets anulados)
 *  Comisión   = % de la venta bruta según el registro de Comisiones de la banca
 *               (si no tiene: el del grupo; si no: el del registro de Pagos)
 *  Neto       = Venta − Comisión
 *  (la comisión del supervisor va en el reporte del supervisor)
 *  Resultado  = Neto − Premios
 * Recargas todavía no existen: van en 0.
 */
/** Reportes que se calculan con el balance de sucursales o con las cuentas contables. */
const balRow = (x) => ({ banca: `${x.code} - ${x.name}`, group: x.group, prev: x.prev, sales: x.sales, expenses: x.expenses,
  paid: x.paid, received: x.received, balance: x.balance, daysSince: x.daysSince ?? 0 });
const REPORT_COMPUTE = {
  'balance-corte': async ({ cid, to, f }) => (await branchBalances(cid, to, f)).map(balRow),
  'balance-dia-actual': async ({ cid, today, f }) => (await branchBalances(cid, today, f)).map(balRow),
  'balance-dia': async ({ cid, from, to, f }) => {
    if ((new Date(to) - new Date(from)) / 86400000 > 62) throw bad('Para el balance por día el rango máximo es de 62 días');
    const out = [];
    for (let d = new Date(`${from}T12:00:00Z`); d <= new Date(`${to}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
      const day = d.toISOString().slice(0, 10);
      const rows = await branchBalances(cid, day, f);
      const sum = (k) => r2(rows.reduce((acc, x) => acc + x[k], 0));
      out.push({ date: day.split('-').reverse().join('-'), prev: sum('prev'), sales: sum('sales'), expenses: sum('expenses'),
        paid: sum('paid'), received: sum('received'), balance: sum('balance') });
    }
    return out;
  },
  'mayor-general': async ({ cid, from, to, account }) => {
    if (!account) throw bad('Seleccione la cuenta contable');
    const acc = (await q('select code, name from accounting_accounts where consortium_id = $1 and code = $2', [cid, account])).rows[0];
    if (!acc) throw bad('Cuenta contable no encontrada');
    // Débito = dinero que entra al responsable; Crédito = dinero que sale
    const mv = (await q(
      `with who as (
         select 'custodio' as k, id, name from collectors where consortium_id = $1 and account = $3
         union all select 'caja', id, name from cash_accounts where consortium_id = $1 and account = $3),
       m as (
         select m.business_date as d, w.name as who,
                case m.action when 'cobro' then 'Cobro ' else case m.action when 'entrega' then 'Entrega ' else 'Gasto ' end end
                  || coalesce(b.code || ' - ' || b.name, '') || coalesce(' · ' || m.note, '') as "desc",
                case when m.action = 'cobro' then m.amount else 0 end as debit,
                case when m.action <> 'cobro' then m.amount else 0 end as credit, m.created_at as o
           from collector_moves m join who w on w.k = 'custodio' and w.id = m.collector_id left join bancas b on b.id = m.banca_id
          where m.status = 'approved' and m.business_date <= $2
         union all
         select t.business_date, w.name, 'Transferencia ' || case when t.to_kind = w.k and t.to_id = w.id then 'recibida' else 'enviada' end || coalesce(' · ' || t.note, ''),
                case when t.to_kind = w.k and t.to_id = w.id then t.amount else 0 end,
                case when t.from_kind = w.k and t.from_id = w.id then t.amount else 0 end, t.created_at
           from transfers t join who w on (t.to_kind = w.k and t.to_id = w.id) or (t.from_kind = w.k and t.from_id = w.id)
          where t.consortium_id = $1 and t.voided_at is null and t.business_date <= $2)
       select * from m order by d, o`,
      [cid, to, account],
    )).rows;
    let saldo = 0; const out = [];
    for (const x of mv) {
      const day = x.d.toISOString ? x.d.toISOString().slice(0, 10) : String(x.d);
      if (day < from) { saldo += Number(x.debit) - Number(x.credit); continue; }
      if (!out.length) out.push({ date: '', who: '', desc: `Saldo inicial ${acc.code} - ${acc.name}`, debit: 0, credit: 0, saldo: r2(saldo), bold: true });
      saldo += Number(x.debit) - Number(x.credit);
      out.push({ date: day.split('-').reverse().join('-'), who: x.who, desc: x.desc, debit: r2(x.debit), credit: r2(x.credit), saldo: r2(saldo) });
    }
    if (!out.length) out.push({ date: '', who: '', desc: `Saldo inicial ${acc.code} - ${acc.name}`, debit: 0, credit: 0, saldo: r2(saldo), bold: true });
    return out;
  },
};

/** Reportes genéricos (ver src/reports.js). */
r.get('/reports/run/:key', h(async (req, res) => {
  const rep = Object.hasOwn(REPORTS, req.params.key) ? REPORTS[req.params.key] : null;
  if (!rep) throw notFound('Reporte no encontrado');
  const today = await businessDate();
  const from = req.query.from ? isoDate(req.query.from, 'fecha desde') : today;
  const to = req.query.to ? isoDate(req.query.to, 'fecha hasta') : today;
  if (from > to) throw bad('La fecha desde no puede ser mayor que la fecha hasta');
  if ((new Date(to) - new Date(from)) / 86400000 > 370) throw bad('El rango máximo es de un año');
  const opt = (v) => (v && v !== 'ALL' ? Number(v) : null);
  const status = ['valid', 'void', 'paid'].includes(req.query.status) ? req.query.status : null;
  const f = { groupId: opt(req.query.groupId), bancaId: opt(req.query.bancaId), routeId: opt(req.query.routeId) };
  let rows;
  if (Object.hasOwn(REPORT_COMPUTE, req.params.key)) {
    rows = await REPORT_COMPUTE[req.params.key]({ cid: req.cid, from, to, today, f, account: req.query.account ? String(req.query.account) : null });
  } else {
    // Multi: el superadministrador ve todos los consorcios (o el que elija); los demás solo el suyo
    let first = req.cid;
    if (rep.multi) {
      const pick = opt(req.query.consortiumId);
      first = req.admin.is_super
        ? (pick ? [pick] : (await q('select id from consortiums order by id')).rows.map((x) => x.id))
        : [req.cid];
    }
    const all = [first, from, to, f.groupId, f.bancaId, f.routeId, status];
    const n = Math.max(...[...rep.sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    const raw = (await q(rep.sql, all.slice(0, n))).rows;
    rows = rep.rows ? rep.rows(raw) : raw.map((x) => {
      const o = rep.map ? rep.map(x) : { ...x };
      delete o.o;
      return o;
    });
  }
  for (const o of rows) for (const c of rep.columns) if (c.type) o[c.key] = Math.round(Number(o[c.key] || 0) * 100) / 100;
  const totals = rep.totals ? Object.fromEntries(rep.totals.map((k) => [k, Math.round(rows.reduce((a, x) => a + Number(x[k] || 0), 0) * 100) / 100])) : null;
  res.json({ key: req.params.key, title: rep.title, from, to, columns: rep.columns, rows, totals, generatedAt: new Date().toISOString() });
}));
/** Detalle de Jugadas (F10): cuánto se ha jugado a cada número en una fecha y lotería. */
r.get('/reports/f10', h(async (req, res) => {
  const date = req.query.date ? isoDate(req.query.date, 'fecha') : await businessDate();
  const opt = (v) => (v && v !== 'ALL' ? Number(v) : null);
  const lotteryId = req.query.lotteryId && req.query.lotteryId !== 'ALL' ? String(req.query.lotteryId) : null;
  const rows = (await q(
    `select p.play_type, p.number, sum(p.amount) as amount, count(*)::int as plays
       from ticket_plays p join tickets t on t.id = p.ticket_id
       join bancas b on b.id = t.banca_id
      where b.consortium_id = $1 and t.status <> 'void' and t.business_date = $2
        and ($3::int is null or b.group_id = $3) and ($4::int is null or b.id = $4) and ($5::text is null or p.lottery_id = $5)
      group by 1, 2`,
    [req.cid, date, opt(req.query.groupId), opt(req.query.bancaId), lotteryId],
  )).rows;
  const r2 = (n) => Math.round(Number(n) * 100) / 100;
  const quiniela = {};
  for (let i = 0; i < 100; i++) quiniela[String(i).padStart(2, '0')] = 0;
  const pale = []; const tripleta = [];
  for (const x of rows) {
    if (x.play_type === 'quiniela') quiniela[x.number] = r2(x.amount);
    else (x.play_type === 'pale' ? pale : tripleta).push({ number: x.number, amount: r2(x.amount), plays: x.plays });
  }
  const byAmount = (a, b) => b.amount - a.amount || a.number.localeCompare(b.number);
  pale.sort(byAmount); tripleta.sort(byAmount);
  const sum = (arr) => r2(arr.reduce((a, x) => a + x, 0));
  res.json({
    date, quiniela, pale, tripleta,
    totals: { quiniela: sum(Object.values(quiniela)), pale: sum(pale.map((x) => x.amount)), tripleta: sum(tripleta.map((x) => x.amount)) },
  });
}));

r.get('/reports/catalog', h(async (req, res) => {
  res.json({ isSuper: !!req.admin.is_super, reports: Object.entries(REPORTS).map(([key, x]) => ({ key, title: x.title, filters: x.multi ? [...x.filters, 'consortium'] : x.filters })) });
}));

r.get('/reports/sales-summary', h(async (req, res) => {
  const from = isoDate(req.query.from, 'fecha desde');
  const to = isoDate(req.query.to, 'fecha hasta');
  if (from > to) throw bad('La fecha desde no puede ser mayor que la fecha hasta');
  const days = (new Date(to) - new Date(from)) / 86400000;
  if (days > 370) throw bad('El rango máximo es de un año');
  const opt = (v) => (v && v !== 'ALL' ? Number(v) : null);
  const groupId = opt(req.query.groupId);
  const bancaId = opt(req.query.bancaId);
  const routeId = opt(req.query.routeId);

  const rows = (await q(
    `with sales as (
       select t.banca_id, p.lottery_id, p.play_type, sum(p.amount) as amt, sum(p.prize) as prize
         from tickets t
         join ticket_plays p on p.ticket_id = t.id
         join bancas b on b.id = t.banca_id
        where b.consortium_id = $1 and t.business_date between $2 and $3 and t.status <> 'void'
        group by 1, 2, 3
     )
     select b.id, b.code, b.name, b.active, g.id as group_id, g.name as group_name,
            coalesce(sum(x.amt), 0) as sales,
            coalesce(sum(x.prize), 0) as prizes,
            coalesce(sum(x.amt * coalesce(cv.pct, 0) / 100), 0) as commission,
            coalesce(sum(x.amt * coalesce(sv.pct, 0) / 100), 0) as sup_commission
       from bancas b
       join groups g on g.id = b.group_id
       left join payout_profiles pp on pp.id = coalesce(b.payout_profile_id, g.payout_profile_id)
       left join sales x on x.banca_id = b.id
       left join commission_values cv
              on cv.profile_id = coalesce(b.commission_profile_id, g.commission_profile_id, pp.commission_profile_id)
             and cv.lottery_id = x.lottery_id and cv.play_type = x.play_type
       left join commission_values sv
              on sv.profile_id = pp.sup_commission_profile_id
             and sv.lottery_id = x.lottery_id and sv.play_type = x.play_type
      where b.consortium_id = $1
        and ($4::int is null or g.id = $4)
        and ($5::int is null or b.id = $5)
        and ($6::int is null or b.route_id = $6)
      group by b.id, g.id
     having b.active or coalesce(sum(x.amt), 0) > 0
      order by g.name, b.code`,
    [req.cid, from, to, groupId, bancaId, routeId],
  )).rows;

  const r2 = (n) => Math.round(Number(n) * 100) / 100;
  const groups = new Map();
  for (const x of rows) {
    const sales = r2(x.sales);
    const commission = r2(x.commission);
    const supCommission = r2(x.sup_commission);
    const prizes = r2(x.prizes);
    const net = r2(sales - commission);
    const result = r2(net - prizes);
    const banca = {
      id: x.id, code: x.code, name: x.name,
      sales, commission, supCommission, net, prizes, result,
      recharge: { sales: 0, commission: 0, net: 0 },
      total: result,
    };
    if (!groups.has(x.group_id)) groups.set(x.group_id, { id: x.group_id, name: x.group_name, bancas: [] });
    groups.get(x.group_id).bancas.push(banca);
  }
  const sum = (list) => {
    const keys = ['sales', 'commission', 'supCommission', 'net', 'prizes', 'result', 'total'];
    const o = Object.fromEntries(keys.map((k) => [k, r2(list.reduce((a, b) => a + b[k], 0))]));
    o.recharge = { sales: 0, commission: 0, net: 0 };
    return o;
  };
  const out = [...groups.values()].map((g) => ({ ...g, totals: sum(g.bancas) }));
  const k = (await q('select name from consortiums where id = $1', [req.cid])).rows[0];
  res.json({
    consortium: k?.name || '',
    from, to,
    generatedAt: new Date().toISOString(),
    groups: out,
    totals: sum(out.flatMap((g) => g.bancas)),
    bancaCount: rows.length,
  });
}));

// ---------------------------------------------------------------- monitorear balance
const KINDS = ['banca', 'custodio', 'caja', 'empleado'];
const ENTITY = {
  banca: { own: 'select 1 from bancas where id = $1 and consortium_id = $2', name: "select code || ' - ' || name as n from bancas where id = $1" },
  custodio: { own: 'select 1 from collectors where id = $1 and consortium_id = $2', name: 'select name as n from collectors where id = $1' },
  caja: { own: 'select 1 from cash_accounts where id = $1 and consortium_id = $2', name: 'select name as n from cash_accounts where id = $1' },
  empleado: { own: 'select 1 from employees where id = $1 and consortium_id = $2', name: 'select name as n from employees where id = $1' },
};
async function ownEntity(kind, rawId, cid, c = { query: q }) {
  if (!KINDS.includes(kind)) throw bad('Tipo inválido');
  const id = Number(rawId);
  if (!Number.isInteger(id) || id < 1 || !(await c.query(ENTITY[kind].own, [id, cid])).rows[0]) throw notFound();
  return id;
}
const dayParam = async (v) => (v ? isoDate(v) : businessDate());
const optInt = (v) => (v && v !== 'ALL' ? Number(v) : null);
const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;

/** Transferencias de un tipo (entradas d/p y salidas d/p) por id, hasta la fecha. */
const TRANSFER_SUMS = (kind) => `
  select id, sum(din) as din, sum(pin) as pin, sum(dout) as dout, sum(pout) as pout from (
    select to_id as id, case when business_date = $2 then amount else 0 end as din,
           case when business_date < $2 then amount else 0 end as pin, 0 as dout, 0 as pout
      from transfers where consortium_id = $1 and to_kind = '${kind}' and voided_at is null and business_date <= $2
    union all
    select from_id, 0, 0, case when business_date = $2 then amount else 0 end,
           case when business_date < $2 then amount else 0 end
      from transfers where consortium_id = $1 and from_kind = '${kind}' and voided_at is null and business_date <= $2
  ) x group by id`;

/** Custodios, o Vendedores/Riferos (kind=riferos): Recibido, Pagados, Gastos, Balance Anterior y Balance. */
r.get('/balance/custodians', h(async (req, res) => {
  const date = await dayParam(req.query.date);
  const kinds = req.query.kind === 'riferos' ? ['vendedor', 'rifero'] : ['custodio'];
  const rows = (await q(
    `with m as (
       select collector_id,
              sum(case when business_date = $2 and action = 'cobro'   then amount else 0 end) as rec,
              sum(case when business_date = $2 and action = 'entrega' then amount else 0 end) as pag,
              sum(case when business_date = $2 and action = 'gasto'   then amount else 0 end) as gas,
              sum(case when business_date < $2 then (case action when 'cobro' then amount else -amount end) else 0 end) as prev
         from collector_moves where status = 'approved' and business_date <= $2 group by 1
     ), t as (${TRANSFER_SUMS('custodio')})
     select c.id, c.name, c.token,
            case c.kind when 'vendedor' then 'Vendedores' when 'rifero' then 'Riferos' else coalesce(cg.name, g.name, 'Default') end as grp,
            coalesce(m.rec, 0) + coalesce(t.din, 0) as received,
            coalesce(m.pag, 0) + coalesce(t.dout, 0) as paid,
            coalesce(m.gas, 0) as expenses,
            coalesce(m.prev, 0) + coalesce(t.pin, 0) - coalesce(t.pout, 0) as prev
       from collectors c
       left join routes r on r.id = c.route_id
       left join groups g on g.id = r.group_id
       left join custodian_groups cg on cg.id = c.custodian_group_id
       left join m on m.collector_id = c.id
       left join t on t.id = c.id
      where c.consortium_id = $1 and c.kind = any($3::text[])
        and ($4::int is null or c.id = $4)
        and ($5::text is null or (case c.kind when 'vendedor' then 'Vendedores' when 'rifero' then 'Riferos' else coalesce(cg.name, g.name, 'Default') end) = $5)
      order by grp, c.name`,
    [req.cid, date, kinds, optInt(req.query.id), req.query.group && req.query.group !== 'ALL' ? String(req.query.group) : null],
  )).rows.map((x) => {
    const o = { id: x.id, name: x.name, token: x.token || '', group: x.grp,
      received: r2(x.received), paid: r2(x.paid), expenses: r2(x.expenses), prev: r2(x.prev) };
    o.balance = r2(o.prev + o.received - o.paid - o.expenses);
    return o;
  });
  res.json({ date, rows });
}));

/** Sucursales: Ventas netas, Vnt. Ticket Pend., Gastos, Pagado, Recibido, Balance Anterior y Balance. */
/** Balance de cada sucursal a una fecha (lo usan Monitorear Balance y los reportes de balance). */
async function branchBalances(cid, date, { groupId = null, bancaId = null, routeId = null, days = 0 } = {}) {
  const daysWithout = Math.max(0, Number(days) || 0);
  const rows = (await q(
    `with pl as (
       -- venta neta por jugada: bruta − comisión − premios (misma comisión que el Reporte de Ventas)
       select t.banca_id, t.business_date, p.amount - p.amount * coalesce(cv.pct, 0) / 100 - coalesce(p.prize, 0) as net
         from tickets t
         join ticket_plays p on p.ticket_id = t.id
         join bancas b on b.id = t.banca_id
         join groups g on g.id = b.group_id
         left join payout_profiles pp on pp.id = coalesce(b.payout_profile_id, g.payout_profile_id)
         left join commission_values cv
                on cv.profile_id = coalesce(b.commission_profile_id, g.commission_profile_id, pp.commission_profile_id)
               and cv.lottery_id = p.lottery_id and cv.play_type = p.play_type
        where b.consortium_id = $1 and t.status <> 'void' and t.business_date <= $2
     ), s as (
       select n.banca_id, n.sd, n.sp, coalesce(k.pend, 0) as pend from (
         select banca_id,
                sum(case when business_date = $2 then net else 0 end) as sd,
                sum(case when business_date < $2 then net else 0 end) as sp
           from pl group by 1) n
       left join (
         -- premios ganados que la banca todavía no ha pagado: siguen en sus manos y se suman al balance
         select banca_id, sum(prize_total) as pend from tickets
          where status = 'valid' and prize_total > 0 and business_date <= $2 group by 1) k on k.banca_id = n.banca_id
     ), mv as (
       select banca_id,
              sum(case when business_date = $2 and action = 'gasto' then amount else 0 end) as gd,
              sum(case when business_date < $2 and action = 'gasto' then amount else 0 end) as gp,
              sum(case when business_date = $2 and action = 'cobro' then amount else 0 end) as cd,
              sum(case when business_date = $2 and action = 'entrega' then amount else 0 end) as ed,
              sum(case when business_date < $2 and action = 'cobro' then amount when business_date < $2 and action = 'entrega' then -amount else 0 end) as rp,
              max(case when action = 'cobro' then business_date end) as last_cobro
         from collector_moves where status = 'approved' and banca_id is not null and business_date <= $2 group by 1
     ), t as (${TRANSFER_SUMS('banca')}),
     rc as (
       -- recargas vendidas (lo cobrado menos la comisión de la banca); las fallidas o anuladas no cuentan
       select banca_id, sum(case when business_date = $2 then amount - commission else 0 end) as rd,
              sum(case when business_date < $2 then amount - commission else 0 end) as rp
         from recharges where consortium_id = $1 and status in ('pending','done') and business_date <= $2 group by 1),
     tl as (select from_id as id, max(business_date) as last_t from transfers
             where consortium_id = $1 and from_kind = 'banca' and voided_at is null and business_date <= $2 group by 1)
     select b.id, b.code, b.name, g.id as group_id, g.name as group_name,
            -- opción de Grupos Admin (apagada por defecto): si está apagada los tickets pendientes no se suman
            coalesce(g.config->'adminConfig'->>'showPendingTickets', 'No') = 'Si' as show_pending,
            coalesce(s.sd, 0) as sales, coalesce(s.pend, 0) as pending_sales,
            coalesce(mv.gd, 0) as expenses,
            -- Pagado: lo que la banca entrega al cobrador o a la caja (resta)
            coalesce(mv.cd, 0) + coalesce(t.dout, 0) as paid,
            -- Recibido: lo que el cobrador le lleva a la banca (suma)
            coalesce(mv.ed, 0) + coalesce(t.din, 0) as received,
            coalesce(rc.rd, 0) as recharge_sales,
            coalesce(s.sp, 0) + coalesce(rc.rp, 0) - coalesce(mv.gp, 0)
              - (coalesce(mv.rp, 0) + coalesce(t.pout, 0) - coalesce(t.pin, 0)) as prev,
            greatest(mv.last_cobro, tl.last_t) as last_cuadre
       from bancas b
       join groups g on g.id = b.group_id
       left join s on s.banca_id = b.id
       left join mv on mv.banca_id = b.id
       left join t on t.id = b.id
       left join tl on tl.id = b.id
       left join rc on rc.banca_id = b.id
      where b.consortium_id = $1
        and ($3::int is null or g.id = $3)
        and ($4::int is null or b.id = $4)
        and ($5::int is null or b.route_id = $5)
      order by g.name, b.code`,
    [cid, date, groupId, bancaId, routeId],
  )).rows;
  const out = [];
  for (const x of rows) {
    const daysSince = x.last_cuadre ? Math.round((new Date(date) - new Date(x.last_cuadre)) / 86400000) : null;
    if (daysWithout > 0 && daysSince !== null && daysSince < daysWithout) continue;
    const o = { id: x.id, code: x.code, name: x.name, groupId: x.group_id, group: x.group_name,
      showPending: x.show_pending,
      sales: r2(x.sales), pendingSales: x.show_pending ? r2(x.pending_sales) : 0, rechargeSales: r2(x.recharge_sales), otherSales: 0,
      expenses: r2(x.expenses), paid: r2(x.paid), received: r2(x.received), prev: r2(x.prev), daysSince };
    // Balance = Anterior + Ventas netas + Ticket Pend. + Ventas Recargas − Gastos − Pagado + Recibido.
    // Los premios pagados ya están dentro de Ventas netas (al pagarse salen de Ticket Pend.).
    o.balance = r2(o.prev + o.sales + o.pendingSales + o.rechargeSales - o.expenses - o.paid + o.received);
    out.push(o);
  }
  return out;
}
r.get('/balance/branches', h(async (req, res) => {
  const date = await dayParam(req.query.date);
  const rows = await branchBalances(req.cid, date, { groupId: optInt(req.query.groupId), bancaId: optInt(req.query.bancaId), days: req.query.days });
  res.json({ date, rows });
}));

/** Cajas / Bancos. */
r.get('/balance/accounts', h(async (req, res) => {
  const date = await dayParam(req.query.date);
  const rows = (await q(
    `with t as (${TRANSFER_SUMS('caja')})
     select a.id, a.name, a.token, a.kind,
            coalesce(t.din, 0) as received, coalesce(t.dout, 0) as paid, coalesce(t.pin, 0) - coalesce(t.pout, 0) as prev
       from cash_accounts a left join t on t.id = a.id
      where a.consortium_id = $1 and a.active
        and ($3::int is null or a.id = $3) and ($4::text is null or a.kind = $4)
      order by a.kind, a.name`,
    [req.cid, date, optInt(req.query.id), ['caja', 'banco'].includes(req.query.kind) ? req.query.kind : null],
  )).rows.map((x) => {
    const o = { id: x.id, name: x.name, token: x.token || '', group: x.kind === 'banco' ? 'Bancos' : 'Cajas',
      received: r2(x.received), paid: r2(x.paid), expenses: 0, prev: r2(x.prev) };
    o.balance = r2(o.prev + o.received - o.paid);
    return o;
  });
  res.json({ date, rows });
}));

/**
 * Empleados: Débito = pagos al empleado; Crédito = devoluciones del empleado;
 * Balance = lo pagado acumulado; BalanceCXP = salario − lo pagado en el mes (lo que falta por pagar).
 */
r.get('/balance/employees', h(async (req, res) => {
  const date = await dayParam(req.query.date);
  const rows = (await q(
    `with t as (${TRANSFER_SUMS('empleado')}),
     mo as (select to_id as id, sum(amount) as m from transfers
             where consortium_id = $1 and to_kind = 'empleado' and voided_at is null
               and date_trunc('month', business_date) = date_trunc('month', $2::date) and business_date <= $2 group by 1)
     select e.id, e.name, e.code, e.department, e.salary,
            coalesce(t.din, 0) as debit, coalesce(t.dout, 0) as credit, coalesce(t.pin, 0) - coalesce(t.pout, 0) as prev,
            coalesce(mo.m, 0) as month_paid
       from employees e left join t on t.id = e.id left join mo on mo.id = e.id
      where e.consortium_id = $1 and e.active
        and ($3::int is null or e.id = $3) and ($4::text is null or e.department = $4)
      order by e.department, e.name`,
    [req.cid, date, optInt(req.query.id), req.query.department && req.query.department !== 'ALL' ? String(req.query.department) : null],
  )).rows.map((x) => {
    const o = { id: x.id, name: x.name, code: x.code || '', group: x.department, salary: r2(x.salary),
      prev: r2(x.prev), debit: r2(x.debit), credit: r2(x.credit) };
    o.balance = r2(o.prev + o.debit - o.credit);
    o.payable = r2(Math.max(0, o.salary - Number(x.month_paid)));
    return o;
  });
  res.json({ date, rows });
}));

async function entityName(kind, id) {
  return (await q(ENTITY[kind].name, [id])).rows[0]?.n || `${kind} ${id}`;
}

/** Trans.: movimientos de una banca, custodio, caja o empleado en la fecha. */
r.get('/balance/transactions', h(async (req, res) => {
  const kind = String(req.query.kind);
  const id = await ownEntity(kind, req.query.id, req.cid);
  const date = await dayParam(req.query.date);
  const list = [];
  const tr = (await q(
    `select id, from_kind, from_id, to_kind, to_id, amount, note, created_by,
            to_char(created_at at time zone '${TZ}', 'HH12:MI AM') as at
       from transfers where consortium_id = $1 and business_date = $2 and voided_at is null
        and ((from_kind = $3 and from_id = $4) or (to_kind = $3 and to_id = $4)) order by id`,
    [req.cid, date, kind, id],
  )).rows;
  for (const t of tr) {
    const incoming = t.to_kind === kind && t.to_id === id;
    const other = incoming ? [t.from_kind, t.from_id] : [t.to_kind, t.to_id];
    list.push({
      at: t.at, type: incoming ? 'Entrada' : 'Salida', concept: t.note || 'Transferencia',
      other: `${other[0]}: ${await entityName(other[0], other[1])}`, amount: r2(incoming ? t.amount : -t.amount), by: t.created_by,
    });
  }
  if (kind === 'custodio' || kind === 'banca') {
    const mv = (await q(
      `select m.action, m.amount, m.note, to_char(m.created_at at time zone '${TZ}', 'HH12:MI AM') as at,
              c.name as cname, b.code || ' - ' || b.name as bname
         from collector_moves m left join collectors c on c.id = m.collector_id left join bancas b on b.id = m.banca_id
        where m.status = 'approved' and m.business_date = $1 and ${kind === 'custodio' ? 'm.collector_id' : 'm.banca_id'} = $2
        order by m.id`, [date, id],
    )).rows;
    const LBL = { cobro: 'Cobro', entrega: 'Entrega', gasto: 'Gasto' };
    for (const m of mv) {
      const sign = kind === 'custodio' ? (m.action === 'cobro' ? 1 : -1) : (m.action === 'entrega' ? 1 : -1);
      list.push({ at: m.at, type: LBL[m.action], concept: m.note || LBL[m.action],
        other: kind === 'custodio' ? (m.bname || '—') : m.cname, amount: r2(sign * m.amount), by: m.cname });
    }
  }
  res.json({ name: await entityName(kind, id), date, list });
}));

/** Desglose de un custodio/rifero: lo recibido, pagado y gastado por cada banca en la fecha. */
r.get('/balance/breakdown', h(async (req, res) => {
  const id = await ownEntity('custodio', req.query.id, req.cid);
  const date = await dayParam(req.query.date);
  const rows = (await q(
    `select coalesce(b.code || ' - ' || b.name, 'Sin banca') as banca,
            sum(case when m.action = 'cobro' then m.amount else 0 end) as received,
            sum(case when m.action = 'entrega' then m.amount else 0 end) as paid,
            sum(case when m.action = 'gasto' then m.amount else 0 end) as expenses
       from collector_moves m left join bancas b on b.id = m.banca_id
      where m.collector_id = $1 and m.business_date = $2 and m.status = 'approved'
      group by 1 order by 1`, [id, date],
  )).rows.map((x) => ({ banca: x.banca, received: r2(x.received), paid: r2(x.paid), expenses: r2(x.expenses) }));
  res.json({ name: await entityName('custodio', id), date, rows });
}));

/** Cuadrar / Pagar: mueve dinero entre banca, custodio, caja y empleado. */
r.post('/balance/transfers', h(async (req, res) => {
  const fromKind = String(req.body.fromKind);
  const toKind = String(req.body.toKind);
  const ALLOWED = {
    banca: ['custodio', 'caja'], custodio: ['caja', 'custodio'], caja: ['caja', 'empleado', 'custodio'], empleado: ['caja'],
  };
  if (!ALLOWED[fromKind] || !ALLOWED[fromKind].includes(toKind)) throw bad('Movimiento no permitido');
  const amount = num(req.body.amount, 'monto', { min: 0.01, max: 1e9 });
  const date = await dayParam(req.body.date);
  const note = req.body.note ? String(req.body.note).slice(0, 200) : null;
  const row = await tx(async (c) => {
    const fromId = await ownEntity(fromKind, req.body.fromId, req.cid, c);
    const toId = await ownEntity(toKind, req.body.toId, req.cid, c);
    if (fromKind === toKind && fromId === toId) throw bad('El origen y el destino son el mismo');
    const t = (await c.query(
      `insert into transfers (consortium_id, business_date, from_kind, from_id, to_kind, to_id, amount, note, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
      [req.cid, date, fromKind, fromId, toKind, toId, amount, note, req.admin.username],
    )).rows[0];
    await audit(who(req), 'balance.transfer', { id: t.id, fromKind, fromId, toKind, toId, amount }, c, req.cid);
    return t;
  });
  res.status(201).json({ transfer: row });
}));

// ---- Registros: cajas/bancos, empleados y riferos
r.get('/cash-accounts', h(async (req, res) => {
  res.json({ accounts: (await q('select id, name, token, kind, active from cash_accounts where consortium_id = $1 order by kind, name', [req.cid])).rows });
}));
r.post('/cash-accounts', h(async (req, res) => {
  const kind = req.body.kind === 'banco' ? 'banco' : 'caja';
  const row = (await q(
    'insert into cash_accounts (consortium_id, name, token, kind) values ($1,$2,$3,$4) returning id, name, token, kind',
    [req.cid, str(req.body.name, 'nombre', { max: 80 }), req.body.token ? String(req.body.token).replace(/\D/g, '').slice(0, 5) : null, kind],
  )).rows[0];
  await audit(who(req), 'cash_account.create', { id: row.id }, undefined, req.cid);
  res.status(201).json({ account: row });
}));
r.get('/employees', h(async (req, res) => {
  res.json({ employees: (await q('select id, name, code, department, salary, active from employees where consortium_id = $1 order by department, name', [req.cid])).rows });
}));
r.post('/employees', h(async (req, res) => {
  const row = (await q(
    `insert into employees (consortium_id, name, code, department, salary) values ($1,$2,$3,$4,$5)
     returning id, name, code, department, salary`,
    [req.cid, str(req.body.name, 'nombre', { max: 80 }), req.body.code ? String(req.body.code).slice(0, 20) : null,
      req.body.department ? String(req.body.department).slice(0, 60) : 'General',
      num(req.body.salary, 'salario', { min: 0, max: 1e8, def: 0, required: false })],
  )).rows[0];
  await audit(who(req), 'employee.create', { id: row.id }, undefined, req.cid);
  res.status(201).json({ employee: row });
}));
r.post('/riferos', h(async (req, res) => {
  const name = str(req.body.name, 'nombre', { max: 80 });
  const token = req.body.token ? String(req.body.token).replace(/\D/g, '').slice(0, 5) : randomDigits(5);
  const row = (await q(
    `insert into collectors (name, phone, username, pin_hash, token, consortium_id, kind)
     values ($1,$2,$3,$4,$5,$6,$7) returning id, name, token, kind`,
    [name, req.body.phone ? String(req.body.phone).slice(0, 30) : null, `rif${randomDigits(8)}`, await hash(randomDigits(12)), token, req.cid,
      req.body.kind === 'vendedor' ? 'vendedor' : 'rifero'],
  )).rows[0];
  await audit(who(req), 'rifero.create', { id: row.id }, undefined, req.cid);
  res.status(201).json({ rifero: row });
}));

// ---------------------------------------------------------------- recargas
const RC_STATUS = { pending: 'Pendiente', done: 'Aplicada', failed: 'Fallida', void: 'Anulada' };
r.get('/recharge-settings', h(async (req, res) => {
  const k = (await q('select recharges_enabled, recharge_provider from consortiums where id = $1', [req.cid])).rows[0];
  let ops = (await q('select * from recharge_operators where consortium_id = $1 order by name', [req.cid])).rows;
  if (!ops.length) {
    // compañías de República Dominicana, para empezar
    for (const n of ['Claro', 'Altice', 'Viva']) await q('insert into recharge_operators (consortium_id, name) values ($1,$2) on conflict do nothing', [req.cid, n]);
    ops = (await q('select * from recharge_operators where consortium_id = $1 order by name', [req.cid])).rows;
  }
  res.json({
    enabled: k.recharges_enabled, provider: k.recharge_provider, providers: providerNames(),
    operators: ops.map((o) => ({ id: o.id, name: o.name, commissionPct: Number(o.commission_pct), min: Number(o.min_amount), max: Number(o.max_amount), active: o.active })),
  });
}));
r.put('/recharge-settings', h(async (req, res) => {
  const b = req.body;
  if (b.enabled !== undefined) await q('update consortiums set recharges_enabled = $2 where id = $1', [req.cid, yesNo(b.enabled, false)]);
  if (b.provider !== undefined) {
    if (!providerNames().some((p) => p.id === b.provider)) throw bad('Proveedor inválido');
    await q('update consortiums set recharge_provider = $2 where id = $1', [req.cid, b.provider]);
  }
  if (Array.isArray(b.operators)) {
    for (const o of b.operators) {
      const pct = num(o.commissionPct, 'comisión', { min: 0, max: 100 });
      const min = num(o.min, 'monto mínimo', { min: 1, max: 1e6 });
      const max = num(o.max, 'monto máximo', { min: 1, max: 1e6 });
      if (min > max) throw bad('El monto mínimo no puede ser mayor que el máximo');
      if (o.id) {
        const u = await q('update recharge_operators set commission_pct = $3, min_amount = $4, max_amount = $5, active = $6 where id = $1 and consortium_id = $2',
          [Number(o.id), req.cid, pct, min, max, yesNo(o.active, true)]);
        if (!u.rowCount) throw notFound();
      } else {
        await q('insert into recharge_operators (consortium_id, name, commission_pct, min_amount, max_amount) values ($1,$2,$3,$4,$5)',
          [req.cid, str(o.name, 'compañía', { max: 40 }), pct, min, max]);
      }
    }
  }
  await audit(who(req), 'recharge.settings', { enabled: b.enabled, provider: b.provider }, undefined, req.cid);
  res.json({ ok: true });
}));
r.get('/recharges', h(async (req, res) => {
  const today = await businessDate();
  const from = req.query.from ? isoDate(req.query.from, 'fecha desde') : today;
  const to = req.query.to ? isoDate(req.query.to, 'fecha hasta') : today;
  const status = Object.keys(RC_STATUS).includes(req.query.status) ? req.query.status : null;
  const rows = (await q(
    `select r.id, to_char(r.created_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as at, b.code || ' - ' || b.name as banca,
            o.name as operator, r.phone, r.amount, r.commission, r.status, r.provider_ref
       from recharges r join bancas b on b.id = r.banca_id join recharge_operators o on o.id = r.operator_id
      where r.consortium_id = $1 and r.business_date between $2 and $3 and ($4::text is null or r.status = $4)
      order by r.id desc limit 2000`, [req.cid, from, to, status],
  )).rows;
  res.json({ recharges: rows.map((x) => ({ id: Number(x.id), at: x.at, banca: x.banca, operator: x.operator, phone: x.phone,
    amount: Number(x.amount), commission: Number(x.commission), status: x.status, statusLabel: RC_STATUS[x.status], ref: x.provider_ref || '' })) });
}));
/** La oficina aplica la recarga a mano y la marca: aplicada, fallida o anulada. */
r.put('/recharges/:id', h(async (req, res) => {
  const st = String(req.body.status || '');
  if (!['done', 'failed', 'void'].includes(st)) throw bad('Estatus inválido');
  const u = await q(
    `update recharges set status = $3, provider_ref = coalesce($4, provider_ref), updated_at = now()
      where id = $1 and consortium_id = $2 and status in ('pending', 'done') returning id`,
    [Number(req.params.id), req.cid, st, req.body.ref ? String(req.body.ref).slice(0, 60) : null],
  );
  if (!u.rowCount) throw bad('La recarga no existe o ya fue cerrada');
  await audit(who(req), 'recharge.status', { id: Number(req.params.id), status: st }, undefined, req.cid);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- supervisores
const supRow = (x) => ({ id: x.id, name: x.name, cedula: x.cedula || '', phone: x.phone || '', pct: Number(x.pct), active: x.active, groupIds: x.group_ids || [] });
r.get('/supervisors', h(async (req, res) => {
  const rows = (await q(
    `select s.*, coalesce(array_agg(g.id order by g.name) filter (where g.id is not null), '{}') as group_ids
       from supervisors s left join groups g on g.supervisor_id = s.id
      where s.consortium_id = $1 group by s.id order by s.name`, [req.cid],
  )).rows;
  res.json({ supervisors: rows.map(supRow) });
}));
async function saveSupervisor(req, id = null) {
  const b = req.body;
  const d = {};
  if (b.name !== undefined || !id) d.name = str(b.name, 'nombre', { max: 100 });
  if (b.cedula !== undefined) d.cedula = b.cedula ? String(b.cedula).replace(/[^\d-]/g, '').slice(0, 20) || null : null;
  if (b.phone !== undefined) d.phone = b.phone ? String(b.phone).slice(0, 30) : null;
  if (b.pct !== undefined) d.pct = num(b.pct, 'porcentaje', { min: 0, max: 100 });
  if (b.active !== undefined) d.active = yesNo(b.active, true);
  const groupIds = Array.isArray(b.groupIds) ? b.groupIds.map(Number).filter(Boolean) : null;
  if (groupIds) for (const g of groupIds) await own('groups', g, req.cid);
  return tx(async (c) => {
    let row;
    if (id) {
      if (!(await c.query('select 1 from supervisors where id = $1 and consortium_id = $2', [id, req.cid])).rows[0]) throw notFound();
      if (Object.keys(d).length) { const s = updateSql('supervisors', id, d); await c.query(s.text, s.values); }
      row = { id };
    } else {
      const ins = insertSql('supervisors', { ...d, consortium_id: req.cid });
      row = (await c.query(ins.text, ins.values)).rows[0];
    }
    if (groupIds) {
      await c.query('update groups set supervisor_id = null where supervisor_id = $1 and consortium_id = $2', [row.id, req.cid]);
      if (groupIds.length) await c.query('update groups set supervisor_id = $1 where id = any($2::int[]) and consortium_id = $3', [row.id, groupIds, req.cid]);
    }
    await audit(who(req), id ? 'supervisor.update' : 'supervisor.create', { id: row.id }, c, req.cid);
    return row.id;
  });
}
r.post('/supervisors', h(async (req, res) => res.status(201).json({ id: await saveSupervisor(req) })));
r.put('/supervisors/:id', h(async (req, res) => res.json({ id: await saveSupervisor(req, Number(req.params.id)) })));

// ---------------------------------------------------------------- cuentas contables
const ACC_TYPES = ['activo', 'pasivo', 'capital', 'ingreso', 'gasto'];
// Catálogo básico que se carga la primera vez que un consorcio abre sus cuentas
const ACC_DEFAULTS = [
  ['1101', 'Caja General', 'activo'], ['1102', 'Bancos', 'activo'], ['1103', 'Efectivo en Custodios / Cobradores', 'activo'],
  ['1104', 'Efectivo en Bancas', 'activo'], ['2101', 'Premios por Pagar', 'pasivo'], ['3101', 'Capital', 'capital'],
  ['4101', 'Ventas de Lotería', 'ingreso'], ['5101', 'Premios Pagados', 'gasto'], ['5102', 'Comisiones de Bancas', 'gasto'],
  ['5103', 'Gastos Operativos', 'gasto'], ['5104', 'Salarios', 'gasto'],
];
const accRow = (x) => ({ id: x.id, code: x.code, name: x.name, type: x.type, active: x.active });

r.get('/accounting-accounts', h(async (req, res) => {
  let rows = (await q('select * from accounting_accounts where consortium_id = $1 order by code', [req.cid])).rows;
  if (!rows.length) {
    for (const [code, name, type] of ACC_DEFAULTS) {
      await q('insert into accounting_accounts (consortium_id, code, name, type) values ($1,$2,$3,$4) on conflict do nothing', [req.cid, code, name, type]);
    }
    rows = (await q('select * from accounting_accounts where consortium_id = $1 order by code', [req.cid])).rows;
  }
  res.json({ accounts: rows.map(accRow) });
}));

function accData(b) {
  const d = {};
  if (b.code !== undefined) {
    d.code = str(b.code, 'código', { max: 20 });
    if (!/^[0-9][0-9.-]*$/.test(d.code)) throw bad('El código debe ser numérico (ej. 1101 o 1.1.01)');
  }
  if (b.name !== undefined) d.name = str(b.name, 'nombre', { max: 100 });
  if (b.type !== undefined) {
    if (!ACC_TYPES.includes(b.type)) throw bad('Tipo de cuenta inválido');
    d.type = b.type;
  }
  if (b.active !== undefined) d.active = yesNo(b.active, true);
  return d;
}
async function accUniqueCode(cid, code, exceptId = 0) {
  if ((await q('select 1 from accounting_accounts where consortium_id = $1 and code = $2 and id <> $3', [cid, code, exceptId])).rows[0]) {
    throw bad(`Ya existe una cuenta con el código ${code}`);
  }
}
r.post('/accounting-accounts', h(async (req, res) => {
  const d = accData(req.body);
  if (!d.code || !d.name) throw bad('Indique el código y el nombre');
  await accUniqueCode(req.cid, d.code);
  const ins = insertSql('accounting_accounts', { type: 'activo', ...d, consortium_id: req.cid });
  const row = (await q(ins.text, ins.values)).rows[0];
  await audit(who(req), 'account.create', { id: row.id, code: row.code }, undefined, req.cid);
  res.status(201).json({ account: accRow(row) });
}));
r.put('/accounting-accounts/:id', h(async (req, res) => {
  const id = Number(req.params.id);
  const cur = (await q('select * from accounting_accounts where id = $1 and consortium_id = $2', [id, req.cid])).rows[0];
  if (!cur) throw notFound();
  const d = accData(req.body);
  if (d.code && d.code !== cur.code) {
    await accUniqueCode(req.cid, d.code, id);
    // mantener enlazados a los responsables que usaban el código anterior
    await q('update collectors set account = $1 where consortium_id = $2 and account = $3', [d.code, req.cid, cur.code]);
    await q('update cash_accounts set account = $1 where consortium_id = $2 and account = $3', [d.code, req.cid, cur.code]);
  }
  const s = updateSql('accounting_accounts', id, d);
  const row = (await q(s.text, s.values)).rows[0];
  await audit(who(req), 'account.update', { id, fields: Object.keys(d) }, undefined, req.cid);
  res.json({ account: accRow(row) });
}));

// ---------------------------------------------------------------- registro de responsables
// Un solo registro para custodios/cobradores, vendedores, riferos, cajas y bancos.
const RESP_PEOPLE = ['custodio', 'vendedor', 'rifero'];
const RESP_ACCOUNTS = ['caja', 'banco'];
const RESP_TYPES = [...RESP_PEOPLE, ...RESP_ACCOUNTS];
const yesNo = (v, def) => (v === undefined || v === null || v === '' ? def : v === true || v === 'Si' || v === 'true');

function parseRef(ref) {
  const m = /^(custodio|vendedor|rifero|caja|banco)-(\d+)$/.exec(String(ref || ''));
  if (!m) throw notFound();
  return { kind: m[1], id: Number(m[2]), table: RESP_ACCOUNTS.includes(m[1]) ? 'cash_accounts' : 'collectors' };
}
async function newToken(c = { query: q }) {
  for (let i = 0; i < 20; i++) {
    const t = randomDigits(5);
    const used = (await c.query('select 1 from collectors where token = $1 union all select 1 from cash_accounts where token = $1', [t])).rows[0];
    if (!used) return t;
  }
  return randomDigits(5);
}

r.get('/custodian-groups', h(async (req, res) => {
  res.json({ groups: (await q('select id, name from custodian_groups where consortium_id = $1 order by name', [req.cid])).rows });
}));
r.post('/custodian-groups', h(async (req, res) => {
  const name = str(req.body.name, 'nombre', { max: 60 });
  const row = (await q('select id, name from custodian_groups where consortium_id = $1 and lower(name) = lower($2)', [req.cid, name])).rows[0]
    || (await q('insert into custodian_groups (consortium_id, name) values ($1,$2) returning id, name', [req.cid, name])).rows[0];
  res.status(201).json({ group: row });
}));

r.get('/responsables', h(async (req, res) => {
  const rows = (await q(
    `select kind || '-' || id as ref, kind, name, coalesce(token, '') as token, active from collectors where consortium_id = $1
     union all
     select kind || '-' || id, kind, name, coalesce(token, ''), active from cash_accounts where consortium_id = $1
     order by name, ref`, [req.cid],
  )).rows;
  res.json({ responsables: rows });
}));

r.get('/responsables/:ref', h(async (req, res) => {
  const { kind, id, table } = parseRef(req.params.ref);
  const x = table === 'collectors'
    ? (await q(`select c.*, cg.name as custodian_group_name, r.name as route_name from collectors c
                  left join custodian_groups cg on cg.id = c.custodian_group_id left join routes r on r.id = c.route_id
                 where c.id = $1 and c.kind = $2 and c.consortium_id = $3`, [id, kind, req.cid])).rows[0]
    : (await q('select * from cash_accounts where id = $1 and kind = $2 and consortium_id = $3', [id, kind, req.cid])).rows[0];
  if (!x) throw notFound();
  res.json({ responsable: {
    ref: req.params.ref, kind, name: x.name, cedula: x.cedula || '', token: x.token || '', active: x.active,
    externalCode: x.external_code || '', account: x.account || '', username: x.username || null,
    routeId: x.route_id || null, custodianGroupId: x.custodian_group_id || null,
    balanceLimit: Number(x.balance_limit || 0), allowExceed: !!x.allow_exceed, validateRoute: x.validate_route !== false,
  } });
}));

async function respData(b, cid, isPeople) {
  const d = {};
  if (b.name !== undefined) d.name = str(b.name, 'descripción', { max: 100 });
  if (b.cedula !== undefined) d.cedula = b.cedula ? String(b.cedula).replace(/[^\d-]/g, '').slice(0, 20) || null : null;
  if (b.externalCode !== undefined) d.external_code = b.externalCode ? String(b.externalCode).slice(0, 40) : null;
  if (b.account !== undefined) {
    d.account = b.account ? String(b.account).slice(0, 20) : null;
    if (d.account && !(await q('select 1 from accounting_accounts where consortium_id = $1 and code = $2', [cid, d.account])).rows[0]) {
      throw bad('Cuenta contable no encontrada');
    }
  }
  if (b.active !== undefined) d.active = yesNo(b.active, true);
  if (isPeople) {
    if (b.routeId !== undefined) d.route_id = await ownOpt('routes', b.routeId, cid);
    if (b.custodianGroupId !== undefined) d.custodian_group_id = await ownOpt('custodian_groups', b.custodianGroupId, cid);
    if (b.balanceLimit !== undefined) d.balance_limit = num(b.balanceLimit, 'límite de balance', { min: 0, max: 1e9, def: 0, required: false });
    if (b.allowExceed !== undefined) d.allow_exceed = yesNo(b.allowExceed, true);
    if (b.validateRoute !== undefined) d.validate_route = yesNo(b.validateRoute, true);
  }
  return d;
}

r.post('/responsables', h(async (req, res) => {
  const kind = String(req.body.kind || '');
  if (!RESP_TYPES.includes(kind)) throw bad('Seleccione el tipo');
  const people = RESP_PEOPLE.includes(kind);
  const d = await respData(req.body, req.cid, people);
  if (!d.name) throw bad('Indique la descripción');
  const token = await newToken();
  let out = { token };
  if (people) {
    const pin = randomDigits(6);
    const username = `${kind === 'custodio' ? 'cob' : kind.slice(0, 3)}${randomDigits(6)}`;
    const ins = insertSql('collectors', { ...d, kind, token, username, pin_hash: await hash(pin), consortium_id: req.cid });
    const row = (await q(ins.text, ins.values)).rows[0];
    out = { ...out, ref: `${kind}-${row.id}`, username, initialPin: pin };
  } else {
    const ins = insertSql('cash_accounts', { ...d, kind, token, consortium_id: req.cid });
    const row = (await q(ins.text, ins.values)).rows[0];
    out = { ...out, ref: `${kind}-${row.id}` };
  }
  await audit(who(req), 'responsable.create', { ref: out.ref }, undefined, req.cid);
  res.status(201).json(out);
}));

r.put('/responsables/:ref', h(async (req, res) => {
  const { kind, id, table } = parseRef(req.params.ref);
  if (!(await q(`select 1 from ${table} where id = $1 and kind = $2 and consortium_id = $3`, [id, kind, req.cid])).rows[0]) throw notFound();
  const d = await respData(req.body, req.cid, table === 'collectors');
  // el tipo solo puede cambiar dentro de su misma familia (persona ↔ persona, caja ↔ banco)
  if (req.body.kind && req.body.kind !== kind) {
    const same = table === 'collectors' ? RESP_PEOPLE : RESP_ACCOUNTS;
    if (!same.includes(req.body.kind)) throw bad('No se puede cambiar una persona a caja/banco ni al revés');
    d.kind = req.body.kind;
  }
  if (!Object.keys(d).length) return res.json({ ok: true, ref: req.params.ref });
  const s = updateSql(table, id, d);
  await q(s.text, s.values);
  await audit(who(req), 'responsable.update', { ref: req.params.ref, fields: Object.keys(d) }, undefined, req.cid);
  res.json({ ok: true, ref: `${d.kind || kind}-${id}` });
}));

/** Eliminar: si ya tiene movimientos se desactiva para no perder el historial. */
r.delete('/responsables/:ref', h(async (req, res) => {
  const { kind, id, table } = parseRef(req.params.ref);
  if (!(await q(`select 1 from ${table} where id = $1 and kind = $2 and consortium_id = $3`, [id, kind, req.cid])).rows[0]) throw notFound();
  const tk = table === 'collectors' ? 'custodio' : 'caja';
  const used = (await q(
    `select 1 from transfers where consortium_id = $3 and ((from_kind = $2 and from_id = $1) or (to_kind = $2 and to_id = $1))
     ${table === 'collectors' ? 'union all select 1 from collector_moves where collector_id = $1' : ''} limit 1`,
    [id, tk, req.cid],
  )).rows[0];
  if (used) {
    await q(`update ${table} set active = false where id = $1`, [id]);
    await audit(who(req), 'responsable.deactivate', { ref: req.params.ref }, undefined, req.cid);
    return res.json({ ok: true, deactivated: true });
  }
  await q(`delete from ${table} where id = $1`, [id]);
  await audit(who(req), 'responsable.delete', { ref: req.params.ref }, undefined, req.cid);
  res.json({ ok: true, deleted: true });
}));

// ---------------------------------------------------------------- consorcios (solo superadministrador)
const SLUG_RE = /^[a-z0-9]{2,20}$/;

r.get('/consortiums', requireSuper, h(async (_req, res) => {
  res.json({ consortiums: (await q(
    `select k.id, k.slug, k.name, k.cashier_prefix, k.max_bancas, k.active, k.created_at, k.limit_profile_id, k.features_off,
            (select name from limit_profiles lp where lp.id = k.limit_profile_id) as limit_profile_name,
            (select count(*)::int from bancas b where b.consortium_id = k.id) as bancas,
            (select count(*)::int from terminals t join bancas b on b.id = t.banca_id where b.consortium_id = k.id) as terminals,
            (select string_agg(a.username, ', ' order by a.id) from admin_users a where a.consortium_id = k.id) as admins
       from consortiums k order by k.id`,
  )).rows });
}));

/** Crea un consorcio con su primer administrador. La clave se muestra una sola vez. */
r.post('/consortiums', requireSuper, h(async (req, res) => {
  const slug = str(req.body.slug, 'código', { max: 20 }).toLowerCase();
  if (!SLUG_RE.test(slug)) throw bad('El código debe tener de 2 a 20 letras minúsculas o números, sin espacios');
  const name = str(req.body.name, 'nombre', { max: 100 });
  const maxBancas = num(req.body.maxBancas, 'máx. bancas', { min: 0, max: 100000, def: 0, required: false });
  const adminUser = str(req.body.adminUser, 'usuario administrador', { min: 3, max: 40 }).toLowerCase();
  const adminPassword = req.body.adminPassword
    ? str(req.body.adminPassword, 'clave', { min: 10, max: 100 })
    : `${randomDigits(5)}-${randomDigits(5)}`;
  const off = req.body.featuresOff !== undefined ? featuresOff(req.body.featuresOff) : [];
  const out = await tx(async (c) => {
    const k = (await c.query(
      'insert into consortiums (slug, name, cashier_prefix, max_bancas, features_off) values ($1,$2,$3,$4,$5) returning *',
      [slug, name, slug, maxBancas, off],
    )).rows[0];
    await c.query(
      'insert into admin_users (username, password_hash, consortium_id) values ($1,$2,$3)',
      [adminUser, await hash(adminPassword), k.id],
    );
    await audit(who(req), 'consortium.create', { id: k.id, slug }, c, k.id);
    return k;
  });
  res.status(201).json({ consortium: out, admin: { username: adminUser, initialPassword: adminPassword } });
}));

r.put('/consortiums/:id', requireSuper, h(async (req, res) => {
  const id = Number(req.params.id);
  const data = {};
  if (req.body.name !== undefined) data.name = str(req.body.name, 'nombre', { max: 100 });
  if (req.body.maxBancas !== undefined) data.max_bancas = num(req.body.maxBancas, 'máx. bancas', { min: 0, max: 100000 });
  if (req.body.limitProfileId !== undefined) {
    data.limit_profile_id = req.body.limitProfileId ? num(req.body.limitProfileId, 'límites', { min: 1 }) : null;
    await checkLimitProfile(data.limit_profile_id);
  }
  if (req.body.featuresOff !== undefined) data.features_off = featuresOff(req.body.featuresOff);
  if (req.body.slug !== undefined) {
    const slug = str(req.body.slug, 'código', { max: 20 }).toLowerCase();
    if (!SLUG_RE.test(slug)) throw bad('El código debe tener de 2 a 20 letras minúsculas o números, sin espacios');
    data.slug = slug;
    data.cashier_prefix = slug; // solo cambia el usuario de las terminales nuevas
  }
  if (req.body.active !== undefined) {
    data.active = bool(req.body.active);
    if (!data.active && id === req.cid) throw bad('No puede desactivar su propio consorcio');
  }
  const s = updateSql('consortiums', id, data);
  const row = (await q(s.text, s.values)).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'consortium.update', { id, fields: Object.keys(data) }, undefined, id);
  res.json({ consortium: row });
}));

/** Agrega otro administrador a un consorcio (o restablece la clave de uno existente). */
r.post('/consortiums/:id/admins', requireSuper, h(async (req, res) => {
  const id = Number(req.params.id);
  if (!(await q('select 1 from consortiums where id = $1', [id])).rows[0]) throw notFound();
  const username = str(req.body.username, 'usuario', { min: 3, max: 40 }).toLowerCase();
  const password = `${randomDigits(5)}-${randomDigits(5)}`;
  const row = (await q(
    `insert into admin_users (username, password_hash, consortium_id) values ($1,$2,$3)
     on conflict (username) do update set password_hash = excluded.password_hash,
            failed_attempts = 0, locked_until = null, tokens_valid_after = now()
       where admin_users.consortium_id = excluded.consortium_id and not admin_users.is_super
     returning id`,
    [username, await hash(password), id],
  )).rows[0];
  if (!row) throw bad('Ese usuario ya existe en otro consorcio');
  await audit(who(req), 'consortium.admin', { id, username }, undefined, id);
  res.status(201).json({ username, initialPassword: password });
}));


// ------------------------------------------------------------------ mensajes con las bancas (POS)
r.get('/pos-messages', h(async (req, res) => {
  const rows = (await q(
    `select m.id, m.from_office as "fromOffice", m.body, m.created_by as "by", m.read_at is not null as "read",
            m.banca_id as "bancaId", b.code || ' - ' || b.name as banca,
            to_char(m.created_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as at,
            (select count(*)::int from pos_message_reads r where r.message_id = m.id) as reads
       from pos_messages m left join bancas b on b.id = m.banca_id
      where m.consortium_id = $1 and m.created_at > now() - interval '60 days'
      order by m.created_at desc limit 300`, [req.cid],
  )).rows.map((x) => ({ ...x, id: String(x.id), bancaId: x.bancaId ? String(x.bancaId) : '' }));
  await q(`update pos_messages set read_at = now() where consortium_id = $1 and not from_office and read_at is null`, [req.cid]);
  res.json({ messages: rows, unread: rows.filter((x) => !x.fromOffice && !x.read).length });
}));
r.post('/pos-messages', h(async (req, res) => {
  const body = str(req.body.body, 'mensaje', { max: 500 });
  const bancaId = req.body.bancaId ? await own('bancas', req.body.bancaId, req.cid) : null;
  const row = (await q(
    `insert into pos_messages (consortium_id, banca_id, from_office, body, created_by) values ($1,$2,true,$3,$4) returning id`,
    [req.cid, bancaId, body, req.admin.username],
  )).rows[0];
  await audit(who(req), 'pos_message.send', { id: row.id, bancaId }, undefined, req.cid);
  res.status(201).json({ id: String(row.id) });
}));
r.delete('/pos-messages/:id', h(async (req, res) => {
  const row = (await q('delete from pos_messages where id = $1 and consortium_id = $2 returning id', [Number(req.params.id) || 0, req.cid])).rows[0];
  if (!row) throw notFound();
  res.json({ ok: true });
}));

export default r;

export { branchBalances };
