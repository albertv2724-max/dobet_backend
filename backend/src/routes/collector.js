import { Router } from 'express';
import rateLimit from 'express-rate-limit';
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

r.post('/login', loginLimiter, h(async (req, res) => {
  const username = str(req.body.username, 'usuario', { max: 60 }).toLowerCase();
  const pin = str(req.body.pin, 'PIN', { max: 40 });
  const row = (await q(
    `select c.*, k.active as consortium_active
       from collectors c join consortiums k on k.id = c.consortium_id where lower(c.username) = $1`,
    [username],
  )).rows[0];
  await guardedLogin('collectors', row, () => verify(pin, row.pin_hash));
  if (!row.active || !row.consortium_active) throw forbidden('Cobrador desactivado');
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

  if (bancaId !== null) {
    // Solo puede registrar movimientos de bancas de su ruta
    const ok = (await q('select 1 from bancas where id = $1 and route_id = $2 and active and consortium_id = $3', [bancaId, c.route_id, c.consortium_id])).rows[0];
    if (!ok) throw forbidden('Esa banca no pertenece a su ruta');
  } else if (action !== 'gasto') {
    throw bad('Seleccione la banca');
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
