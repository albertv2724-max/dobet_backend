import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { loginUserLimiter } from '../limits.js';
import { q, businessDate, audit } from '../db.js';
import { sign, requireCollector, guardedLogin } from '../auth.js';
import { h, bad, forbidden, str, num, verify } from '../util.js';

const r = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos. Espere unos minutos.' },
});

r.post('/login', loginLimiter, loginUserLimiter, h(async (req, res) => {
  const username = str(req.body.username, 'usuario', { max: 60 }).toLowerCase();
  const pin = str(req.body.pin, 'PIN', { max: 40 });
  const row = (await q(
    `select c.*, k.active as consortium_active, k.features_off
       from collectors c join consortiums k on k.id = c.consortium_id where lower(c.username) = $1`,
    [username],
  )).rows[0];
  await guardedLogin('collectors', row, () => verify(pin, row.pin_hash), req.ip);
  if (!row.active || !row.consortium_active) throw forbidden('Cobrador desactivado');
  if ((row.features_off || []).includes('cobrador')) throw forbidden('Cobrador desactivado por la oficina');
  res.json({ token: sign({ typ: 'collector', sub: row.id }, '12h'), name: row.name });
}));

/** Bancas de la ruta del cobrador con el resultado neto de ayer y lo movido hoy. */
r.get('/bancas', requireCollector, h(async (req, res) => {
  const c = req.collector;
  const today = await businessDate();
  const rows = (await q(
    `with y as (select ($1::date - 1) as d)
     select b.id, b.code, b.name,
       coalesce((select sum(t.total) from tickets t, y where t.banca_id = b.id and t.business_date = y.d and t.status <> 'void'), 0) as sales,
       coalesce((select sum(t.prize_total) from tickets t, y where t.banca_id = b.id and t.business_date = y.d and t.status <> 'void'), 0) as prizes,
       coalesce((select sum(m.amount) from collector_moves m, y where m.banca_id = b.id and m.business_date = y.d and m.action = 'gasto' and m.status = 'approved'), 0) as expenses,
       coalesce((select sum(m.amount) from collector_moves m where m.banca_id = b.id and m.business_date = $1 and m.action in ('cobro','entrega') and m.status = 'approved'), 0) as collected_today
       from bancas b
      where b.active and b.route_id is not null and b.route_id = $2 and b.consortium_id = $3
      order by b.code`,
    [today, c.route_id, c.consortium_id],
  )).rows;
  res.json({
    date: today,
    bancas: rows.map((b) => ({
      id: b.id, code: b.code, name: b.name,
      yesterday: { sales: b.sales, prizes: b.prizes, expenses: b.expenses, net: b.sales - b.prizes - b.expenses },
      collectedToday: b.collected_today,
    })),
  });
}));

r.post('/moves', requireCollector, h(async (req, res) => {
  const c = req.collector;
  const action = str(req.body.action, 'acción', { max: 20 });
  if (!['cobro', 'entrega', 'gasto'].includes(action)) throw bad('Acción inválida');
  const amount = Math.round(num(req.body.amount, 'monto', { min: 0.01, max: 100_000_000 }) * 100) / 100;
  const note = req.body.note ? str(req.body.note, 'nota', { max: 300 }) : null;
  const bancaId = req.body.bancaId ? Number(req.body.bancaId) : null;

  const cfg = (await q('select validate_route, allow_exceed, balance_limit from collectors where id = $1', [c.id])).rows[0] || {};
  if (bancaId !== null) {
    // "Validar Ruta en Cuadre": con Sí solo puede trabajar las bancas de su ruta; con No, cualquier banca del consorcio
    const ok = cfg.validate_route === false
      ? (await q('select 1 from bancas where id = $1 and active and consortium_id = $2', [bancaId, c.consortium_id])).rows[0]
      : (await q('select 1 from bancas where id = $1 and route_id = $2 and active and consortium_id = $3', [bancaId, c.route_id, c.consortium_id])).rows[0];
    if (!ok) throw forbidden('Esa banca no pertenece a su ruta');
  } else if (action !== 'gasto') {
    throw bad('Seleccione la banca');
  }

  // "Permitir Exceder": si está en No, no puede entregar ni gastar más de lo que tiene (su balance + Límite Balance)
  if (action !== 'cobro' && !cfg.allow_exceed) {
    const bal = Number((await q(
      `select coalesce((select sum(case action when 'cobro' then amount else -amount end) from collector_moves
                         where collector_id = $1 and (status = 'approved' or (action = 'gasto' and status = 'pending'))), 0)
            + coalesce((select sum(amount) from transfers where to_kind = 'custodio' and to_id = $1 and voided_at is null), 0)
            - coalesce((select sum(amount) from transfers where from_kind = 'custodio' and from_id = $1 and voided_at is null), 0) as b`,
      [c.id],
    )).rows[0].b);
    const max = Math.round((bal + Number(cfg.balance_limit || 0)) * 100) / 100;
    if (amount > max) throw bad(`Excede su balance: solo tiene RD$ ${Math.max(0, max).toFixed(2)} disponible. Pida que le transfieran lo que falta.`);
  }

  const date = await businessDate();
  const status = action === 'gasto' ? 'pending' : 'approved'; // los gastos requieren aprobación del administrador
  const row = (await q(
    `insert into collector_moves (business_date, collector_id, banca_id, action, amount, note, status)
     values ($1,$2,$3,$4,$5,$6,$7) returning id, status`,
    [date, c.id, bancaId, action, amount, note, status],
  )).rows[0];
  await audit(`collector:${c.username}`, 'move.create', { id: row.id, action, amount, bancaId }, undefined, c.consortium_id);
  res.status(201).json({ id: row.id, status: row.status });
}));

r.get('/moves', requireCollector, h(async (req, res) => {
  const rows = (await q(
    `select m.id, to_char(m.created_at at time zone 'America/Santo_Domingo','DD-MM-YYYY HH12:MI AM') as "when",
            m.action, m.amount, m.status, m.note, b.code as "bancaCode", b.name as "bancaName"
       from collector_moves m left join bancas b on b.id = m.banca_id
      where m.collector_id = $1
      order by m.id desc limit 100`,
    [req.collector.id],
  )).rows;
  res.json({ moves: rows });
}));

export default r;
