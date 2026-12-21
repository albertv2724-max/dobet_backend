/**
 * Cálculo de premios. `pay` trae cuánto se paga por cada peso:
 *   q1, q2, q3 (quiniela 1er/2do/3er), dobles (quiniela doble: 00, 11 … 99 que sale en 1ra),
 *   p12, p13, p23 (palé 1ra-2da, 1ra-3ra, 2da-3ra), t3, t2 (tripleta 3 y 2 números).
 * Vienen del registro de Pagos de la banca o del grupo; si no hay, de los pagos del grupo.
 */
export function computePrize(number, amount, res, pay) {
  const wins = [res.b1, res.b2, res.b3];
  // si un número sale dos veces (74-74-04) cada aparición se paga según su posición
  const at = (n) => wins.map((w, i) => (w === n ? i : -1)).filter((i) => i >= 0);
  if (number.length === 2) {
    let total = 0;
    for (const i of at(number)) {
      if (i === 0) total += pay.dobles > 0 && number[0] === number[1] ? amount * pay.dobles : amount * pay.q1;
      else total += amount * (i === 1 ? pay.q2 : pay.q3);
    }
    return total;
  }
  if (number.length === 4) {
    const a = number.slice(0, 2);
    const b = number.slice(2, 4);
    if (a === b) return 0;
    let total = 0;
    for (const i of at(a)) {
      for (const j of at(b)) {
        const pair = [i, j].sort().join('');
        total += amount * (pair === '01' ? pay.p12 : pair === '02' ? pay.p13 : pay.p23);
      }
    }
    return total;
  }
  if (number.length === 6) {
    const nums = [number.slice(0, 2), number.slice(2, 4), number.slice(4, 6)];
    if (new Set(nums).size < 3) return 0;
    const hits = nums.filter((n) => wins.includes(n)).length;
    if (hits === 3) return amount * pay.t3;
    if (hits === 2) return amount * pay.t2;
    return 0;
  }
  return 0;
}

/** Factores de pago de una jugada: registro de Pagos (si tiene valores para esa lotería) o el grupo. */
export function payFor(row) {
  const n = (v) => Number(v || 0);
  const q = row.q_has ? { q1: n(row.q1), q2: n(row.q2), q3: n(row.q3), dobles: n(row.qd) }
    : { q1: n(row.pay_q1), q2: n(row.pay_q2), q3: n(row.pay_q3), dobles: 0 };
  const p = row.p_has ? { p12: n(row.p12), p13: n(row.p13), p23: n(row.p23) }
    : { p12: n(row.pay_pale), p13: n(row.pay_pale), p23: n(row.pay_pale23) };
  const t = row.t_has ? { t3: n(row.t3), t2: n(row.t2) }
    : { t3: n(row.pay_tripleta), t2: n(row.pay_tripleta2) };
  return { ...q, ...p, ...t };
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
            g.pay_q1, g.pay_q2, g.pay_q3, g.pay_pale, g.pay_pale23, g.pay_tripleta, g.pay_tripleta2,
            pq.profile_id is not null as q_has, pq.v1 as q1, pq.v2 as q2, pq.v3 as q3, pq.v4 as qd,
            pp.profile_id is not null as p_has, pp.v1 as p12, pp.v2 as p13, pp.v3 as p23,
            pt.profile_id is not null as t_has, pt.v1 as t3, pt.v2 as t2
       from ticket_plays p
       join tickets t on t.id = p.ticket_id
       join bancas b  on b.id = t.banca_id
       join groups g  on g.id = b.group_id
       left join payout_values pq on pq.profile_id = coalesce(b.payout_profile_id, g.payout_profile_id)
                                 and pq.lottery_id = p.lottery_id and pq.play_type = 'quiniela'
       left join payout_values pp on pp.profile_id = coalesce(b.payout_profile_id, g.payout_profile_id)
                                 and pp.lottery_id = p.lottery_id and pp.play_type = 'pale'
       left join payout_values pt on pt.profile_id = coalesce(b.payout_profile_id, g.payout_profile_id)
                                 and pt.lottery_id = p.lottery_id and pt.play_type = 'tripleta'
      where t.business_date = $1 and p.lottery_id = $2 and t.status in ('valid','paid')
        and b.consortium_id = $3 and p.play_type <> 'super_pale'`,
    [date, lotteryId, consortiumId],
  )).rows;

  const sp = await settleSuperPale(client, consortiumId, date, lotteryId);
  if (!plays.length) return { plays: sp.plays, winners: sp.winners };

  const ids = [];
  const prizes = [];
  const ticketIds = new Set();
  let winners = 0;
  for (const p of plays) {
    const prize = complete ? computePrize(p.number, Number(p.amount), resRow, payFor(p)) : 0;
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
  return { plays: plays.length + sp.plays, winners: winners + sp.winners };
}

/**
 * Super Palé: gana si los dos números salen en PRIMERA, uno en cada lotería (en cualquier orden).
 * Se liquida cuando las dos loterías tienen su resultado completo.
 */
export function superPaleWins(number, resA, resB) {
  const a = number.slice(0, 2); const b = number.slice(2, 4);
  if (!resA?.b1 || !resB?.b1 || a === b) return false;
  return (a === resA.b1 && b === resB.b1) || (b === resA.b1 && a === resB.b1);
}

async function settleSuperPale(client, consortiumId, date, lotteryId) {
  const plays = (await client.query(
    `select p.id, p.ticket_id, p.number, p.amount, p.lottery_id, p.lottery2_id,
            (select min(v.v1) from payout_values v
              where v.profile_id = coalesce(b.payout_profile_id, g.payout_profile_id) and v.play_type = 'super_pale'
                and v.lottery_id in (p.lottery_id, p.lottery2_id) and v.v1 > 0) as pay
       from ticket_plays p
       join tickets t on t.id = p.ticket_id
       join bancas b  on b.id = t.banca_id
       join groups g  on g.id = b.group_id
      where t.business_date = $1 and p.play_type = 'super_pale' and (p.lottery_id = $2 or p.lottery2_id = $2)
        and t.status in ('valid','paid') and b.consortium_id = $3`,
    [date, lotteryId, consortiumId],
  )).rows;
  if (!plays.length) return { plays: 0, winners: 0 };
  const lots = [...new Set(plays.flatMap((p) => [p.lottery_id, p.lottery2_id]))];
  const res = new Map((await client.query(
    `select lottery_id, b1, b2, b3 from daily_results
      where consortium_id = $1 and business_date = $2 and lottery_id = any($3::text[])`, [consortiumId, date, lots],
  )).rows.filter((r) => r.b1 && r.b2 && r.b3).map((r) => [r.lottery_id, r]));
  const ids = []; const prizes = []; const done = []; const ticketIds = new Set();
  let winners = 0;
  for (const p of plays) {
    const ra = res.get(p.lottery_id); const rb = res.get(p.lottery2_id);
    const complete = !!(ra && rb);
    const prize = complete && superPaleWins(p.number, ra, rb) ? Math.round(Number(p.amount) * Number(p.pay || 0) * 100) / 100 : 0;
    ids.push(p.id); prizes.push(prize); done.push(complete); ticketIds.add(p.ticket_id);
    if (prize > 0) winners++;
  }
  await client.query(
    `update ticket_plays p set prize = v.prize, settled = v.done
       from unnest($1::bigint[], $2::numeric[], $3::boolean[]) as v(id, prize, done)
      where p.id = v.id`,
    [ids, prizes, done],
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
