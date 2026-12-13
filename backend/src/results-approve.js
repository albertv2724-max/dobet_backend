// Guardar un resultado en la pizarra de un consorcio (lo usan el panel y WhatsApp).
import { q, tx, audit } from './db.js';
import { settleLottery } from './settle.js';
import { bad, notFound } from './util.js';

export async function saveResultFor(cid, actor, date, lotteryId, b1, b2, b3, extra = {}) {
  if (b1 && b2 && b3 && new Set([b1, b2, b3]).size < 3) throw bad('Los tres números no pueden repetirse');
  return tx(async (c) => {
    const lot = (await c.query('select 1 from lotteries where id = $1', [lotteryId])).rows[0];
    if (!lot) throw notFound('Lotería no encontrada');
    const paid = (await c.query(
      `select 1 from tickets t join ticket_plays p on p.ticket_id = t.id join bancas b on b.id = t.banca_id
        where t.business_date = $1 and (p.lottery_id = $2 or p.lottery2_id = $2) and t.status = 'paid' and b.consortium_id = $3 limit 1`,
      [date, lotteryId, cid],
    )).rows[0];
    if (paid) throw bad('Ya hay tickets pagados con esta lotería: no se puede modificar el resultado');
    await c.query(
      `insert into daily_results (consortium_id, business_date, lottery_id, b1, b2, b3) values ($6,$1,$2,$3,$4,$5)
       on conflict (consortium_id, business_date, lottery_id)
       do update set b1 = excluded.b1, b2 = excluded.b2, b3 = excluded.b3, updated_at = now()`,
      [date, lotteryId, b1, b2, b3, cid],
    );
    const settled = await settleLottery(c, cid, date, lotteryId);
    await audit(actor, 'results.save', { date, lotteryId, b1, b2, b3, ...extra, ...settled }, c, cid);
    return settled;
  });
}

const iso = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d));

/** Aprueba una sugerencia en TODOS los consorcios activos que todavía no tienen ese resultado (superadministrador). */
export async function approveSuggestionAll(id, actor) {
  const sg = (await q('select * from result_suggestions where id = $1', [id])).rows[0];
  if (!sg) throw notFound('Sugerencia no encontrada');
  if (sg.status === 'rejected') throw bad('Esa sugerencia ya fue rechazada');
  const date = iso(sg.business_date);
  const ks = (await q(
    `select k.id, k.name from consortiums k where k.active and not exists (
       select 1 from daily_results d where d.consortium_id = k.id and d.business_date = $1 and d.lottery_id = $2 and d.b1 is not null)
     order by k.id`, [date, sg.lottery_id],
  )).rows;
  const done = []; const failed = [];
  for (const k of ks) {
    try {
      await saveResultFor(k.id, actor, date, sg.lottery_id, sg.b1, sg.b2, sg.b3, { approvedSuggestion: Number(id), method: sg.method });
      done.push(k.name);
    } catch (e) { failed.push(`${k.name}: ${e.message}`); }
  }
  await q("update result_suggestions set status = 'approved', decided_by = $2 where id = $1", [id, actor]);
  return { sg, done, failed };
}

export async function rejectSuggestion(id, actor) {
  const u = await q("update result_suggestions set status = 'rejected', decided_by = $2 where id = $1 and status = 'pending' returning *", [id, actor]);
  if (!u.rowCount) throw bad('La sugerencia no existe o ya fue decidida');
  return u.rows[0];
}
