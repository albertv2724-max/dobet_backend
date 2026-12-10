/**
 * Cálculo de premios. Los factores de pago vienen de la tabla `groups`
 * (cada grupo puede tener su propio perfil de pago).
 */

export function computePrize(number, amount, res, pay) {
  const wins = [res.b1, res.b2, res.b3];
  if (number.length === 2) {
    if (number === res.b1) return amount * pay.pay_q1;
    if (number === res.b2) return amount * pay.pay_q2;
    if (number === res.b3) return amount * pay.pay_q3;
    return 0;
  }
  if (number.length === 4) {
    const a = number.slice(0, 2);
    const b = number.slice(2, 4);
    if (a === b) return 0;
    const posA = wins.indexOf(a);
    const posB = wins.indexOf(b);
    if (posA < 0 || posB < 0) return 0;
    // combinaciones con el 1er premio pagan pay_pale; 2do-3ro paga pay_pale23
    return amount * ((posA === 0 || posB === 0) ? pay.pay_pale : pay.pay_pale23);
  }
  if (number.length === 6) {
    const nums = [number.slice(0, 2), number.slice(2, 4), number.slice(4, 6)];
    if (new Set(nums).size < 3) return 0;
    const hits = nums.filter((n) => wins.includes(n)).length;
    if (hits === 3) return amount * pay.pay_tripleta;
    if (hits === 2) return amount * pay.pay_tripleta2;
    return 0;
  }
  return 0;
}

/**
 * Recalcula los premios de todas las jugadas de una lotería en una fecha.
 * Si la pizarra está incompleta, deja los premios en 0 y sin liquidar.
 */
export async function settleLottery(client, consortiumId, date, lotteryId) {
  const resRow = (await client.query(
    'select b1, b2, b3 from daily_results where consortium_id=$3 and business_date=$1 and lottery_id=$2',
    [date, lotteryId, consortiumId],
  )).rows[0];
  const complete = !!(resRow && resRow.b1 && resRow.b2 && resRow.b3);

  const plays = (await client.query(
    `select p.id, p.ticket_id, p.number, p.amount,
            g.pay_q1, g.pay_q2, g.pay_q3, g.pay_pale, g.pay_pale23, g.pay_tripleta, g.pay_tripleta2
       from ticket_plays p
       join tickets t on t.id = p.ticket_id
       join bancas b  on b.id = t.banca_id
       join groups g  on g.id = b.group_id
      where t.business_date = $1 and p.lottery_id = $2 and t.status in ('valid','paid')
        and b.consortium_id = $3`,
    [date, lotteryId, consortiumId],
  )).rows;

  if (!plays.length) return { plays: 0, winners: 0 };

  const ids = [];
  const prizes = [];
  const ticketIds = new Set();
  let winners = 0;
  for (const p of plays) {
    const prize = complete ? computePrize(p.number, p.amount, resRow, p) : 0;
    ids.push(p.id);
    prizes.push(Math.round(prize * 100) / 100);
    ticketIds.add(p.ticket_id);
    if (prize > 0) winners++;
  }

  await client.query(
    `update ticket_plays p set prize = v.prize, settled = $3
       from unnest($1::bigint[], $2::numeric[]) as v(id, prize)
      where p.id = v.id`,
    [ids, prizes, complete],
  );
  await client.query(
    `update tickets t set prize_total = s.total
       from (select ticket_id, coalesce(sum(prize),0) as total
               from ticket_plays where ticket_id = any($1::bigint[]) group by ticket_id) s
      where t.id = s.ticket_id`,
    [[...ticketIds]],
  );
  return { plays: plays.length, winners };
}
