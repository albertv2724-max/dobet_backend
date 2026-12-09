import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { q, tx, businessDate, audit, TZ } from '../db.js';
import { sign, requireAdmin, guardedLogin } from '../auth.js';
import { settleLottery } from '../settle.js';
import {
  h, bad, notFound, str, num, bool, isoDate, twoDigits, hash, verify, genPairCode, randomDigits, pingStatus,
} from '../util.js';

const r = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos. Espere unos minutos.' },
});

r.post('/login', loginLimiter, h(async (req, res) => {
  const username = str(req.body.username, 'usuario', { max: 60 }).toLowerCase();
  const password = str(req.body.password, 'clave', { max: 100 });
  const row = (await q('select * from admin_users where lower(username) = $1', [username])).rows[0];
  await guardedLogin('admin_users', row, () => verify(password, row.password_hash));
  res.json({ token: sign({ typ: 'admin', sub: row.id }, '8h') });
}));

r.use(requireAdmin);
const who = (req) => `admin:${req.admin.username}`;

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
  return out;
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

r.get('/groups', h(async (_req, res) => {
  res.json({ groups: (await q('select * from groups order by name')).rows });
}));

r.post('/groups', h(async (req, res) => {
  const s = insertSql('groups', groupPayload(req.body));
  const row = (await q(s.text, s.values)).rows[0];
  await audit(who(req), 'group.create', { id: row.id });
  res.status(201).json({ group: row });
}));

r.put('/groups/:id', h(async (req, res) => {
  const s = updateSql('groups', Number(req.params.id), groupPayload(req.body, true));
  const row = (await q(s.text, s.values)).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'group.update', { id: row.id });
  res.json({ group: row });
}));

/** Activa/apaga todas las terminales de un grupo (equivale a "Grupos Admin"). */
r.post('/groups/:id/terminals-state', h(async (req, res) => {
  const active = bool(req.body.active);
  const id = Number(req.params.id);
  const n = await tx(async (c) => {
    await c.query('update bancas set active = $2 where group_id = $1', [id, active]);
    const u = await c.query(
      'update terminals set active = $2 where banca_id in (select id from bancas where group_id = $1)',
      [id, active],
    );
    await audit(who(req), 'group.terminals_state', { id, active }, c);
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
      where ($1::int is null or r.group_id = $1)
      order by g.name, r.name`,
    [req.query.groupId ? Number(req.query.groupId) : null],
  )).rows;
  res.json({ routes: rows });
}));

r.post('/routes', h(async (req, res) => {
  const row = (await q(
    'insert into routes (name, group_id, days) values ($1,$2,$3) returning *',
    [str(req.body.name, 'nombre', { max: 100 }), num(req.body.groupId, 'grupo', { min: 1 }), req.body.days ? str(req.body.days, 'días', { max: 60 }) : 'Lun-Dom'],
  )).rows[0];
  res.status(201).json({ route: row });
}));

r.delete('/routes/:id', h(async (req, res) => {
  await q('delete from routes where id = $1', [Number(req.params.id)]);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- bancas y terminales
async function createBancaWithTerminal(c, b) {
  const code = String(b.code ?? '').replace(/\D/g, '');
  if (!code) throw bad('El código de banca debe ser numérico');
  const name = str(b.name, 'nombre', { max: 100 });
  const groupId = num(b.groupId, 'grupo', { min: 1 });
  const banca = (await c.query(
    `insert into bancas (code, name, group_id, route_id, daily_limit, max_play, header1, header2, address, phone, footer, config)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning *`,
    [
      code, name, groupId, b.routeId ? Number(b.routeId) : null,
      num(b.dailyLimit, 'límite diario', { min: 0, def: 0, required: false }),
      num(b.maxPlay, 'máx. jugada', { min: 0, def: 0, required: false }),
      b.header1 ?? null, b.header2 ?? null, b.address ?? null, b.phone ?? null, b.footer ?? null,
      JSON.stringify(b.config && typeof b.config === 'object' ? b.config : {}),
    ],
  )).rows[0];

  // Cada banca nace con su terminal #1. La clave inicial es aleatoria y se muestra una sola vez.
  const password = b.password ? str(b.password, 'clave', { min: 6, max: 100 }) : randomDigits(6);
  const pairCode = genPairCode();
  const term = (await c.query(
    `insert into terminals (banca_id, terminal_no, name, cashier, password_hash, pair_code, printer_type)
     values ($1, 1, $2, $3, $4, $5, $6) returning id, cashier`,
    [banca.id, `${name} - POS 1`, code, await hash(password), pairCode, ['bt58', 'bt80', 'sunmi'].includes(b.printerType) ? b.printerType : 'bt58'],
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
      order by b.code`,
    [
      req.query.groupId ? Number(req.query.groupId) : null,
      req.query.routeId ? Number(req.query.routeId) : null,
      req.query.q ? `%${String(req.query.q).slice(0, 60)}%` : null,
    ],
  )).rows;
  res.json({ bancas: rows });
}));

r.post('/bancas', h(async (req, res) => {
  const out = await tx((c) => createBancaWithTerminal(c, req.body));
  await audit(who(req), 'banca.create', { id: out.banca.id });
  res.status(201).json(out);
}));

/** Genera varias bancas de golpe ("Generar Automáticas"). Devuelve las claves iniciales una sola vez. */
r.post('/bancas/batch', h(async (req, res) => {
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
      }));
    }
    return list;
  });
  await audit(who(req), 'banca.batch', { qty, startCode: raw });
  res.status(201).json({ created: created.map((x) => ({ code: x.banca.code, name: x.banca.name, ...x.terminal })) });
}));

r.put('/bancas/:id', h(async (req, res) => {
  const b = req.body;
  const data = {};
  if (b.name !== undefined) data.name = str(b.name, 'nombre', { max: 100 });
  if (b.groupId !== undefined) data.group_id = num(b.groupId, 'grupo', { min: 1 });
  if (b.routeId !== undefined) data.route_id = b.routeId ? Number(b.routeId) : null;
  if (b.dailyLimit !== undefined) data.daily_limit = num(b.dailyLimit, 'límite', { min: 0 });
  if (b.maxPlay !== undefined) data.max_play = num(b.maxPlay, 'máx. jugada', { min: 0 });
  for (const f of ['header1', 'header2', 'address', 'phone', 'footer']) {
    if (b[f] !== undefined) data[f] = b[f] ? String(b[f]).slice(0, 200) : null;
  }
  if (b.config !== undefined) data.config = JSON.stringify(b.config || {});
  if (b.active !== undefined) data.active = bool(b.active);
  const s = updateSql('bancas', Number(req.params.id), data);
  const row = (await q(s.text, s.values)).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'banca.update', { id: row.id });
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
      order by b.code, t.terminal_no`,
    [
      req.query.groupId ? Number(req.query.groupId) : null,
      req.query.bancaId ? Number(req.query.bancaId) : null,
      req.query.q ? `%${String(req.query.q).slice(0, 60)}%` : null,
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
  if (b.password !== undefined) data.password_hash = await hash(str(b.password, 'clave', { min: 6, max: 100 }));
  const s = updateSql('terminals', Number(req.params.id), data);
  const row = (await q(s.text, s.values)).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'terminal.update', { id: row.id, fields: Object.keys(data) });
  res.json({ ok: true });
}));

/** Nuevo Código de Validación: desvincula el dispositivo actual y permite enlazar otro. */
r.post('/terminals/:id/pair-code', h(async (req, res) => {
  const code = genPairCode();
  const row = (await q(
    `update terminals set pair_code = $2, device_id = null, device_bound_at = null
      where id = $1 returning id`,
    [Number(req.params.id), code],
  )).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'terminal.pair_code', { id: row.id });
  res.json({ pairCode: code });
}));

r.post('/terminals/:id/unbind', h(async (req, res) => {
  const row = (await q(
    'update terminals set device_id = null, device_bound_at = null where id = $1 returning id',
    [Number(req.params.id)],
  )).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'terminal.unbind', { id: row.id });
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- loterías y premios
r.get('/lotteries', h(async (_req, res) => {
  res.json({ lotteries: (await q(
    `select id, name, to_char(close_time,'HH24:MI') as close_time, active, sort from lotteries order by sort, close_time`,
  )).rows });
}));

function closeTime(v) {
  const s = String(v ?? '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw bad('Hora de cierre inválida (use HH:MM en 24 horas)');
  return s;
}

r.post('/lotteries', h(async (req, res) => {
  const name = str(req.body.name, 'nombre', { max: 60 });
  const id = (req.body.id ? str(req.body.id, 'id', { max: 40 }) : name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!id) throw bad('Identificador inválido');
  const row = (await q(
    'insert into lotteries (id, name, close_time, active, sort) values ($1,$2,$3,$4,$5) returning *',
    [id, name, closeTime(req.body.closeTime), bool(req.body.active), num(req.body.sort, 'orden', { min: 0, def: 0, required: false })],
  )).rows[0];
  res.status(201).json({ lottery: row });
}));

r.put('/lotteries/:id', h(async (req, res) => {
  const data = {};
  if (req.body.name !== undefined) data.name = str(req.body.name, 'nombre', { max: 60 });
  if (req.body.closeTime !== undefined) data.close_time = closeTime(req.body.closeTime);
  if (req.body.active !== undefined) data.active = bool(req.body.active);
  if (req.body.sort !== undefined) data.sort = num(req.body.sort, 'orden', { min: 0 });
  const keys = Object.keys(data);
  if (!keys.length) throw bad('Nada que actualizar');
  const row = (await q(
    `update lotteries set ${keys.map((k, i) => `${k} = $${i + 1}`).join(',')} where id = $${keys.length + 1} returning *`,
    [...keys.map((k) => data[k]), req.params.id],
  )).rows[0];
  if (!row) throw notFound();
  res.json({ lottery: row });
}));

r.get('/results', h(async (req, res) => {
  const date = req.query.date ? isoDate(req.query.date) : await businessDate();
  const rows = (await q(
    `select l.id, l.name, to_char(l.close_time,'HH24:MI') as close_time, d.b1, d.b2, d.b3
       from lotteries l left join daily_results d on d.lottery_id = l.id and d.business_date = $1
      order by l.sort, l.close_time`,
    [date],
  )).rows;
  res.json({ date, results: rows });
}));

/** Digita/corrige la pizarra de una lotería y liquida todos los tickets de esa fecha. */
r.put('/results', h(async (req, res) => {
  const date = isoDate(req.body.date);
  const lotteryId = str(req.body.lotteryId, 'lotería', { max: 40 });
  const b1 = twoDigits(req.body.b1, '1er premio');
  const b2 = twoDigits(req.body.b2, '2do premio');
  const b3 = twoDigits(req.body.b3, '3er premio');
  if (b1 && b2 && b3 && new Set([b1, b2, b3]).size < 3) throw bad('Los tres números no pueden repetirse');

  const out = await tx(async (c) => {
    const lot = (await c.query('select 1 from lotteries where id = $1', [lotteryId])).rows[0];
    if (!lot) throw notFound('Lotería no encontrada');

    const paid = (await c.query(
      `select 1 from tickets t join ticket_plays p on p.ticket_id = t.id
        where t.business_date = $1 and p.lottery_id = $2 and t.status = 'paid' limit 1`,
      [date, lotteryId],
    )).rows[0];
    if (paid) throw bad('Ya hay tickets pagados con esta lotería: no se puede modificar el resultado');

    await c.query(
      `insert into daily_results (business_date, lottery_id, b1, b2, b3) values ($1,$2,$3,$4,$5)
       on conflict (business_date, lottery_id)
       do update set b1 = excluded.b1, b2 = excluded.b2, b3 = excluded.b3, updated_at = now()`,
      [date, lotteryId, b1, b2, b3],
    );
    const settled = await settleLottery(c, date, lotteryId);
    await audit(who(req), 'results.save', { date, lotteryId, b1, b2, b3, ...settled }, c);
    return settled;
  });
  res.json({ ok: true, ...out });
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
      where ($2::int is null or g.id = $2)
      group by g.id, g.name, b.id, b.code, b.name
      order by g.name, b.code`,
    [date, groupId],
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
        and ($3::int is null or t.banca_id = $3)
      order by t.id desc limit 500`,
    [serial, date, req.query.bancaId ? Number(req.query.bancaId) : null],
  )).rows;
  res.json({ tickets: rows });
}));

r.post('/tickets/:serial/void', h(async (req, res) => {
  const row = (await q(
    "update tickets set status = 'void', voided_at = now() where serial = $1 and status = 'valid' returning id",
    [String(req.params.serial).slice(0, 40)],
  )).rows[0];
  if (!row) throw bad('El ticket no existe o ya no está vigente');
  await audit(who(req), 'ticket.void_admin', { serial: req.params.serial });
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- cobradores y movimientos
r.get('/collectors', h(async (_req, res) => {
  res.json({ collectors: (await q(
    `select c.id, c.name, c.phone, c.username, c.active, c.route_id, r.name as route_name
       from collectors c left join routes r on r.id = c.route_id order by c.name`,
  )).rows });
}));

r.post('/collectors', h(async (req, res) => {
  const pin = req.body.pin ? str(req.body.pin, 'PIN', { min: 4, max: 20 }) : randomDigits(6);
  const row = (await q(
    `insert into collectors (name, phone, route_id, username, pin_hash) values ($1,$2,$3,$4,$5)
     returning id, name, username`,
    [
      str(req.body.name, 'nombre', { max: 100 }), req.body.phone ? str(req.body.phone, 'teléfono', { max: 40 }) : null,
      req.body.routeId ? Number(req.body.routeId) : null,
      str(req.body.username, 'usuario', { min: 3, max: 40 }).toLowerCase(), await hash(pin),
    ],
  )).rows[0];
  await audit(who(req), 'collector.create', { id: row.id });
  res.status(201).json({ collector: row, initialPin: pin });
}));

r.put('/collectors/:id', h(async (req, res) => {
  const data = {};
  if (req.body.name !== undefined) data.name = str(req.body.name, 'nombre', { max: 100 });
  if (req.body.phone !== undefined) data.phone = req.body.phone ? String(req.body.phone).slice(0, 40) : null;
  if (req.body.routeId !== undefined) data.route_id = req.body.routeId ? Number(req.body.routeId) : null;
  if (req.body.active !== undefined) data.active = bool(req.body.active);
  let newPin = null;
  if (req.body.resetPin) {
    newPin = randomDigits(6);
    data.pin_hash = await hash(newPin);
    data.failed_attempts = 0;
    data.locked_until = null;
  }
  const s = updateSql('collectors', Number(req.params.id), data);
  const row = (await q(s.text, s.values)).rows[0];
  if (!row) throw notFound();
  await audit(who(req), 'collector.update', { id: row.id, fields: Object.keys(data) });
  res.json({ ok: true, ...(newPin ? { newPin } : {}) });
}));

r.get('/moves', h(async (req, res) => {
  const date = req.query.date ? isoDate(req.query.date) : await businessDate();
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : null;
  const rows = (await q(
    `select m.id, m.business_date, m.action, m.amount, m.status, m.note, c.name as collector,
            b.code as banca_code, b.name as banca_name,
            to_char(m.created_at at time zone '${TZ}','HH12:MI AM') as at
       from collector_moves m join collectors c on c.id = m.collector_id left join bancas b on b.id = m.banca_id
      where m.business_date = $1 and ($2::text is null or m.status = $2)
      order by m.id desc`,
    [date, status],
  )).rows;
  res.json({ date, moves: rows });
}));

async function decideMove(req, res, status) {
  const row = (await q(
    `update collector_moves set status = $2, decided_by = $3, decided_at = now()
      where id = $1 and status = 'pending' returning id`,
    [Number(req.params.id), status, req.admin.username],
  )).rows[0];
  if (!row) throw bad('El movimiento no existe o ya fue resuelto');
  await audit(who(req), `move.${status}`, { id: row.id });
  res.json({ ok: true });
}
r.post('/moves/:id/approve', h((req, res) => decideMove(req, res, 'approved')));
r.post('/moves/:id/reject', h((req, res) => decideMove(req, res, 'rejected')));

r.get('/audit', h(async (_req, res) => {
  res.json({ log: (await q('select id, actor, action, detail, created_at from audit_log order by id desc limit 200')).rows });
}));

export default r;
