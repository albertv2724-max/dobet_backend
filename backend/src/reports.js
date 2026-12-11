// Reportes genéricos: cada reporte devuelve columnas, filas y totales.
// Filtros comunes: $1 consorcio, $2 desde, $3 hasta, $4 grupo, $5 banca, $6 ruta.
const TZ = 'America/Santo_Domingo';

// Jugadas con su comisión (misma regla que el Reporte de Resumen de Ventas)
const PLAYS = `
  select t.id as ticket_id, t.banca_id, t.business_date, p.amount, coalesce(p.prize, 0) as prize,
         p.amount * coalesce(cv.pct, 0) / 100 as commission
    from tickets t
    join ticket_plays p on p.ticket_id = t.id
    join bancas b on b.id = t.banca_id
    join groups g on g.id = b.group_id
    left join payout_profiles pp on pp.id = coalesce(b.payout_profile_id, g.payout_profile_id)
    left join commission_values cv
           on cv.profile_id = coalesce(b.commission_profile_id, g.commission_profile_id, pp.commission_profile_id)
          and cv.lottery_id = p.lottery_id and cv.play_type = p.play_type
   where b.consortium_id = $1 and t.status <> 'void' and t.business_date between $2 and $3`;

// Igual que PLAYS pero para varios consorcios ($1 = lista de consorcios)
const PLAYS_MULTI = PLAYS.replace('b.consortium_id = $1', 'b.consortium_id = any($1::int[])').replace('select t.id as ticket_id,', 'select b.consortium_id, t.id as ticket_id,');

const BANCA_FILTER = (b = 'b', g = 'g') => `and ($4::int is null or ${g}.id = $4) and ($5::int is null or ${b}.id = $5) and ($6::int is null or ${b}.route_id = $6)`;
const STATUS = { valid: 'Vigente', void: 'Anulado', paid: 'Pagado' };
const money = (label, key) => ({ key, label, type: 'money' });
const text = (label, key) => ({ key, label });

const SALES_COLS = [money('Venta', 'sales'), money('Comisión', 'commission'), money('Neto', 'net'), money('Premios', 'prizes'), money('Resultado', 'result')];
const salesRow = (x) => {
  const o = { sales: +x.sales, commission: +x.commission, prizes: +x.prizes };
  o.net = o.sales - o.commission; o.result = o.net - o.prizes;
  return o;
};

export const REPORTS = {
  'tickets': {
    title: 'Reporte de Tickets', filters: ['range', 'group', 'banca', 'status'],
    columns: [text('Ticket', 'serial'), text('Fecha', 'date'), text('Hora', 'time'), text('Sucursal', 'banca'), text('Terminal', 'terminal'), money('Monto', 'total'), money('Premio', 'prize'), text('Estatus', 'status')],
    totals: ['total', 'prize'],
    sql: `select t.serial, to_char(t.business_date, 'DD-MM-YYYY') as date, to_char(t.created_at at time zone '${TZ}', 'HH12:MI AM') as time,
                 b.code || ' - ' || b.name as banca, tm.name as terminal, t.total, t.prize_total as prize, t.status
            from tickets t join bancas b on b.id = t.banca_id join groups g on g.id = b.group_id join terminals tm on tm.id = t.terminal_id
           where b.consortium_id = $1 and t.business_date between $2 and $3 ${BANCA_FILTER()}
             and ($7::text is null or t.status = $7)
           order by t.created_at desc limit 5000`,
    map: (x) => ({ ...x, status: STATUS[x.status] || x.status }),
  },
  'tickets-pagados': {
    title: 'Reporte de Tickets Pagados', filters: ['range', 'group', 'banca'],
    columns: [text('Ticket', 'serial'), text('Fecha Venta', 'date'), text('Fecha Pago', 'paidAt'), text('Sucursal', 'banca'), text('Pagado en', 'paidBy'), money('Monto', 'total'), money('Premio', 'prize')],
    totals: ['total', 'prize'],
    sql: `select t.serial, to_char(t.business_date, 'DD-MM-YYYY') as date, to_char(t.paid_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as "paidAt",
                 b.code || ' - ' || b.name as banca, coalesce(pb.code || ' - ' || pt.name, '') as "paidBy", t.total, t.prize_total as prize
            from tickets t join bancas b on b.id = t.banca_id join groups g on g.id = b.group_id
            left join terminals pt on pt.id = t.paid_terminal left join bancas pb on pb.id = pt.banca_id
           where b.consortium_id = $1 and t.status = 'paid' and (t.paid_at at time zone '${TZ}')::date between $2 and $3 ${BANCA_FILTER()}
           order by t.paid_at desc limit 5000`,
  },
  'tickets-otra-sucursal': {
    title: 'Reporte de Tickets Pagados en Otra Sucursal', filters: ['range', 'group', 'banca'],
    columns: [text('Ticket', 'serial'), text('Fecha Venta', 'date'), text('Vendido en', 'banca'), text('Pagado en', 'paidBy'), text('Fecha Pago', 'paidAt'), money('Premio', 'prize')],
    totals: ['prize'],
    sql: `select t.serial, to_char(t.business_date, 'DD-MM-YYYY') as date, b.code || ' - ' || b.name as banca,
                 pb.code || ' - ' || pb.name as "paidBy", to_char(t.paid_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as "paidAt", t.prize_total as prize
            from tickets t join bancas b on b.id = t.banca_id join groups g on g.id = b.group_id
            join terminals pt on pt.id = t.paid_terminal join bancas pb on pb.id = pt.banca_id
           where b.consortium_id = $1 and t.status = 'paid' and pb.id <> b.id
             and (t.paid_at at time zone '${TZ}')::date between $2 and $3 ${BANCA_FILTER()}
           order by t.paid_at desc limit 5000`,
  },
  'tickets-pendientes': {
    title: 'Reporte de Tickets Pendientes de Pago', filters: ['range', 'group', 'banca'],
    columns: [text('Ticket', 'serial'), text('Fecha', 'date'), text('Sucursal', 'banca'), text('Terminal', 'terminal'), money('Monto', 'total'), money('Premio', 'prize'), { key: 'days', label: 'Días', type: 'int' }],
    totals: ['total', 'prize'],
    sql: `select t.serial, to_char(t.business_date, 'DD-MM-YYYY') as date, b.code || ' - ' || b.name as banca, tm.name as terminal,
                 t.total, t.prize_total as prize, (current_date - t.business_date) as days
            from tickets t join bancas b on b.id = t.banca_id join groups g on g.id = b.group_id join terminals tm on tm.id = t.terminal_id
           where b.consortium_id = $1 and t.status = 'valid' and t.prize_total > 0 and t.business_date between $2 and $3 ${BANCA_FILTER()}
           order by t.business_date, t.serial limit 5000`,
  },
  'sucursales-perdidas': {
    title: 'Reporte de Sucursales con Pérdidas', filters: ['range', 'group', 'route'],
    columns: [text('Sucursal', 'banca'), text('Grupo', 'group'), ...SALES_COLS],
    totals: ['sales', 'commission', 'net', 'prizes', 'result'],
    sql: `with x as (${PLAYS})
          select b.code || ' - ' || b.name as banca, g.name as "group",
                 sum(x.amount) as sales, sum(x.commission) as commission, sum(x.prize) as prizes
            from x join bancas b on b.id = x.banca_id join groups g on g.id = b.group_id
           where true ${BANCA_FILTER()}
           group by b.id, g.id having sum(x.amount) - sum(x.commission) - sum(x.prize) < 0
           order by sum(x.amount) - sum(x.commission) - sum(x.prize)`,
    map: (x) => ({ banca: x.banca, group: x.group, ...salesRow(x) }),
  },
  'ventas-por-dia': {
    title: 'Reporte Detallado de Ventas por Día', filters: ['range', 'group', 'banca', 'route'],
    columns: [text('Fecha', 'date'), text('Sucursal', 'banca'), ...SALES_COLS],
    totals: ['sales', 'commission', 'net', 'prizes', 'result'],
    sql: `with x as (${PLAYS})
          select to_char(x.business_date, 'DD-MM-YYYY') as date, b.code || ' - ' || b.name as banca,
                 sum(x.amount) as sales, sum(x.commission) as commission, sum(x.prize) as prizes
            from x join bancas b on b.id = x.banca_id join groups g on g.id = b.group_id
           where true ${BANCA_FILTER()}
           group by x.business_date, b.id order by x.business_date, b.code`,
    map: (x) => ({ date: x.date, banca: x.banca, ...salesRow(x) }),
  },
  'ventas-por-ruta': {
    title: 'Resumen de Ventas por Ruta de Recolección', filters: ['range', 'group', 'route'],
    columns: [text('Ruta', 'route'), { key: 'bancas', label: 'Bancas', type: 'int' }, ...SALES_COLS],
    totals: ['bancas', 'sales', 'commission', 'net', 'prizes', 'result'],
    sql: `with x as (${PLAYS})
          select coalesce(r.name, 'Sin Ruta') as route, count(distinct b.id)::int as bancas,
                 sum(x.amount) as sales, sum(x.commission) as commission, sum(x.prize) as prizes
            from x join bancas b on b.id = x.banca_id join groups g on g.id = b.group_id left join routes r on r.id = b.route_id
           where true ${BANCA_FILTER()}
           group by r.id, r.name order by route`,
    map: (x) => ({ route: x.route, bancas: x.bancas, ...salesRow(x) }),
  },
  'sucursales': {
    title: 'Reporte Sucursales (Bancas)', filters: ['group', 'route'],
    columns: [text('Código', 'code'), text('Sucursal', 'name'), text('Grupo', 'group'), text('Ruta', 'route'), { key: 'terminals', label: 'Terminales', type: 'int' }, text('Estatus', 'status')],
    totals: ['terminals'],
    sql: `select b.code, b.name, g.name as "group", coalesce(r.name, '') as route,
                 (select count(*)::int from terminals t where t.banca_id = b.id) as terminals, case when b.active then 'Activa' else 'Inactiva' end as status
            from bancas b join groups g on g.id = b.group_id left join routes r on r.id = b.route_id
           where b.consortium_id = $1 and ($2::date is not null or true) and ($3::date is not null or true) ${BANCA_FILTER()}
           order by g.name, b.code`,
  },
  'grupos': {
    title: 'Reporte Grupo de Banca', filters: [],
    columns: [text('Grupo', 'name'), { key: 'bancas', label: 'Bancas', type: 'int' }, { key: 'active', label: 'Activas', type: 'int' }, text('Comisión', 'commission'), text('Pagos', 'payout'), text('Límite', 'limit')],
    totals: ['bancas', 'active'],
    sql: `select g.name, count(b.id)::int as bancas, count(b.id) filter (where b.active)::int as active,
                 coalesce(cp.name, '') as commission, coalesce(pp.name, '') as payout, coalesce(lp.name, '') as "limit"
            from groups g left join bancas b on b.group_id = g.id
            left join commission_profiles cp on cp.id = g.commission_profile_id
            left join payout_profiles pp on pp.id = g.payout_profile_id
            left join limit_profiles lp on lp.id = g.limit_profile_id
           where g.consortium_id = $1 and ($2::date is not null or true) and ($3::date is not null or true)
             and ($4::int is null or g.id = $4) and ($5::int is null or true) and ($6::int is null or true)
           group by g.id, cp.name, pp.name, lp.name order by g.name`,
  },
  'bancas-limites': {
    title: 'Reporte Bancas Límites', filters: ['group', 'route'],
    columns: [text('Sucursal', 'banca'), text('Grupo', 'group'), text('Límite de la Banca', 'own'), text('Límite del Grupo', 'groupLimit'), text('Límite que Aplica', 'applies')],
    sql: `select b.code || ' - ' || b.name as banca, g.name as "group", coalesce(lb.name, '') as own, coalesce(lg.name, '') as "groupLimit",
                 coalesce(lb.name, lg.name, lk.name, 'Sin límite') as applies
            from bancas b join groups g on g.id = b.group_id join consortiums k on k.id = b.consortium_id
            left join limit_profiles lb on lb.id = b.limit_profile_id
            left join limit_profiles lg on lg.id = g.limit_profile_id
            left join limit_profiles lk on lk.id = k.limit_profile_id
           where b.consortium_id = $1 and ($2::date is not null or true) and ($3::date is not null or true) ${BANCA_FILTER()}
           order by g.name, b.code`,
  },
  'anulados': {
    title: 'Reporte Transacciones Anuladas', filters: ['range', 'group', 'banca'],
    columns: [text('Tipo', 'kind'), text('Referencia', 'ref'), text('Fecha', 'date'), text('Anulado', 'voidedAt'), text('Sucursal', 'banca'), money('Monto', 'amount')],
    totals: ['amount'],
    sql: `select 'Ticket' as kind, t.serial as ref, to_char(t.business_date, 'DD-MM-YYYY') as date,
                 to_char(t.voided_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as "voidedAt", b.code || ' - ' || b.name as banca, t.total as amount, t.voided_at as o
            from tickets t join bancas b on b.id = t.banca_id join groups g on g.id = b.group_id
           where b.consortium_id = $1 and t.status = 'void' and t.business_date between $2 and $3 ${BANCA_FILTER()}
          union all
          select 'Transferencia', '#' || tr.id, to_char(tr.business_date, 'DD-MM-YYYY'), to_char(tr.voided_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM'),
                 '', tr.amount, tr.voided_at
            from transfers tr
           where tr.consortium_id = $1 and tr.voided_at is not null and tr.business_date between $2 and $3 and $4::int is null and $5::int is null and ($6::int is null or true)
           order by o desc limit 5000`,
  },
  'gastos': {
    title: 'Reporte de Gastos', filters: ['range', 'group', 'banca'],
    columns: [text('Fecha', 'date'), text('Custodio', 'collector'), text('Sucursal', 'banca'), text('Nota', 'note'), money('Monto', 'amount'), text('Estatus', 'status')],
    totals: ['amount'],
    sql: `select to_char(m.business_date, 'DD-MM-YYYY') as date, c.name as collector, coalesce(b.code || ' - ' || b.name, '') as banca,
                 coalesce(m.note, '') as note, m.amount, m.status
            from collector_moves m join collectors c on c.id = m.collector_id
            left join bancas b on b.id = m.banca_id left join groups g on g.id = b.group_id
           where c.consortium_id = $1 and m.action = 'gasto' and m.business_date between $2 and $3
             and ($4::int is null or g.id = $4) and ($5::int is null or b.id = $5) and ($6::int is null or b.route_id = $6)
           order by m.business_date desc, m.id desc limit 5000`,
    map: (x) => ({ ...x, status: { approved: 'Aprobado', pending: 'Pendiente', rejected: 'Rechazado' }[x.status] || x.status }),
  },
  'transacciones': {
    title: 'Reporte Administrativo Transacciones', filters: ['range'],
    columns: [text('Fecha', 'date'), text('Tipo', 'kind'), text('Desde', 'from'), text('Hacia', 'to'), text('Nota', 'note'), money('Monto', 'amount')],
    totals: ['amount'],
    sql: `with names as (
            select 'banca' as k, id, code || ' - ' || name as n from bancas where consortium_id = $1
            union all select 'custodio', id, name from collectors where consortium_id = $1
            union all select 'caja', id, name from cash_accounts where consortium_id = $1
            union all select 'empleado', id, name from employees where consortium_id = $1)
          select to_char(m.business_date, 'DD-MM-YYYY') as date,
                 case m.action when 'cobro' then 'Cobro' when 'entrega' then 'Entrega' else 'Gasto' end as kind,
                 case m.action when 'cobro' then coalesce(b.code || ' - ' || b.name, '') else c.name end as "from",
                 case m.action when 'cobro' then c.name when 'entrega' then coalesce(b.code || ' - ' || b.name, '') else '' end as "to",
                 coalesce(m.note, '') as note, m.amount, m.created_at as o
            from collector_moves m join collectors c on c.id = m.collector_id left join bancas b on b.id = m.banca_id
           where c.consortium_id = $1 and m.status = 'approved' and m.business_date between $2 and $3
             and ($4::int is null or true) and ($5::int is null or true) and ($6::int is null or true)
          union all
          select to_char(t.business_date, 'DD-MM-YYYY'), 'Transferencia', coalesce(fn.n, t.from_kind), coalesce(tn.n, t.to_kind), coalesce(t.note, ''), t.amount, t.created_at
            from transfers t left join names fn on fn.k = t.from_kind and fn.id = t.from_id left join names tn on tn.k = t.to_kind and tn.id = t.to_id
           where t.consortium_id = $1 and t.voided_at is null and t.business_date between $2 and $3
           order by o desc limit 5000`,
  },
  'cuadre-custodios': {
    title: 'Reporte Administrativo de Cuadre de Custodios', filters: ['range'],
    columns: [text('Fecha', 'date'), text('Custodio', 'name'), money('Cobrado', 'collected'), money('Entregado', 'delivered'), money('Gastos', 'expenses'), money('Neto', 'net')],
    totals: ['collected', 'delivered', 'expenses', 'net'],
    sql: `select to_char(m.business_date, 'DD-MM-YYYY') as date, c.name,
                 sum(m.amount) filter (where m.action = 'cobro') as collected,
                 sum(m.amount) filter (where m.action = 'entrega') as delivered,
                 sum(m.amount) filter (where m.action = 'gasto') as expenses
            from collector_moves m join collectors c on c.id = m.collector_id
           where c.consortium_id = $1 and m.status = 'approved' and m.business_date between $2 and $3
             and ($4::int is null or true) and ($5::int is null or true) and ($6::int is null or true)
           group by m.business_date, c.id order by m.business_date desc, c.name`,
    map: (x) => { const o = { date: x.date, name: x.name, collected: +x.collected || 0, delivered: +x.delivered || 0, expenses: +x.expenses || 0 }; o.net = o.collected - o.delivered - o.expenses; return o; },
  },
  'monitoreo-custodios': {
    title: 'Reporte de Monitoreo de Custodios', filters: ['range'],
    columns: [text('Custodio', 'name'), text('Token', 'token'), money('Balance Inicial', 'start'), money('Recibido', 'received'), money('Entregado', 'paid'), money('Gastos', 'expenses'), money('Balance Final', 'end')],
    totals: ['start', 'received', 'paid', 'expenses', 'end'],
    sql: `with mv as (
            select collector_id as id,
                   sum(case when business_date < $2 then (case action when 'cobro' then amount else -amount end) else 0 end) as start,
                   sum(case when business_date between $2 and $3 and action = 'cobro' then amount else 0 end) as received,
                   sum(case when business_date between $2 and $3 and action = 'entrega' then amount else 0 end) as paid,
                   sum(case when business_date between $2 and $3 and action = 'gasto' then amount else 0 end) as expenses
              from collector_moves where status = 'approved' and business_date <= $3 group by 1
          ), tr as (
            select id, sum(case when d < $2 then v else 0 end) as start,
                   sum(case when d >= $2 and v > 0 then v else 0 end) as rin, sum(case when d >= $2 and v < 0 then -v else 0 end) as rout
              from (select to_id as id, business_date as d, amount as v from transfers where consortium_id = $1 and to_kind = 'custodio' and voided_at is null and business_date <= $3
                    union all select from_id, business_date, -amount from transfers where consortium_id = $1 and from_kind = 'custodio' and voided_at is null and business_date <= $3) z
             group by id)
          select c.name, coalesce(c.token, '') as token,
                 coalesce(mv.start, 0) + coalesce(tr.start, 0) as start,
                 coalesce(mv.received, 0) + coalesce(tr.rin, 0) as received,
                 coalesce(mv.paid, 0) + coalesce(tr.rout, 0) as paid,
                 coalesce(mv.expenses, 0) as expenses
            from collectors c left join mv on mv.id = c.id left join tr on tr.id = c.id
           where c.consortium_id = $1 and c.kind = 'custodio' and ($4::int is null or true) and ($5::int is null or true) and ($6::int is null or true)
           order by c.name`,
    map: (x) => { const o = { name: x.name, token: x.token, start: +x.start, received: +x.received, paid: +x.paid, expenses: +x.expenses }; o.end = o.start + o.received - o.paid - o.expenses; return o; },
  },
  'estado-resultado': {
    title: 'Reporte de Estado de Resultado', filters: ['range', 'group'],
    columns: [text('Concepto', 'concept'), money('Monto', 'amount')],
    sql: `with x as (${PLAYS} and ($4::int is null or g.id = $4) and ($5::int is null or b.id = $5) and ($6::int is null or b.route_id = $6))
          select (select coalesce(sum(amount), 0) from x) as sales, (select coalesce(sum(commission), 0) from x) as commission,
                 (select coalesce(sum(prize), 0) from x) as prizes,
                 (select coalesce(sum(m.amount), 0) from collector_moves m join collectors c on c.id = m.collector_id
                   where c.consortium_id = $1 and m.action = 'gasto' and m.status = 'approved' and m.business_date between $2 and $3) as expenses,
                 (select coalesce(sum(amount), 0) from transfers where consortium_id = $1 and to_kind = 'empleado' and voided_at is null and business_date between $2 and $3) as salaries`,
    rows: (r) => {
      const x = r[0]; const n = (k) => +x[k];
      const gross = n('sales') - n('commission') - n('prizes');
      const net = gross - n('expenses') - n('salaries');
      return [
        { concept: 'Ventas', amount: n('sales') }, { concept: '(−) Comisiones de bancas', amount: -n('commission') },
        { concept: '(−) Premios', amount: -n('prizes') }, { concept: 'Utilidad Bruta', amount: gross, bold: true },
        { concept: '(−) Gastos operativos', amount: -n('expenses') }, { concept: '(−) Salarios', amount: -n('salaries') },
        { concept: 'Utilidad Neta', amount: net, bold: true },
      ];
    },
  },

  // ---------------------------------------------------------------- supervisor
  'supervisor': {
    title: 'Resumen de Ventas de Supervisor', filters: ['range', 'group'],
    columns: [text('Supervisor', 'supervisor'), { key: 'pct', label: '%', type: 'pct' }, text('Grupo', 'group'), { key: 'bancas', label: 'Bancas', type: 'int' }, money('Venta Bruta', 'sales'), money('Comisión Supervisor', 'commission')],
    totals: ['bancas', 'sales', 'commission'],
    sql: `with x as (${PLAYS})
          select s.name as supervisor, s.pct, g.name as "group", count(distinct b.id)::int as bancas, sum(x.amount) as sales
            from x join bancas b on b.id = x.banca_id join groups g on g.id = b.group_id join supervisors s on s.id = g.supervisor_id
           where true ${BANCA_FILTER()}
           group by s.id, g.id order by s.name, g.name`,
    map: (x) => ({ supervisor: x.supervisor, pct: +x.pct, group: x.group, bancas: x.bancas, sales: +x.sales, commission: Math.round(x.sales * x.pct) / 100 }),
  },

  // ---------------------------------------------------------------- resumido general
  'resumido-general': {
    title: 'Reporte de Resumido General', filters: ['range', 'group', 'route'],
    columns: [text('Grupo', 'group'), { key: 'bancas', label: 'Bancas', type: 'int' }, { key: 'tickets', label: 'Tickets', type: 'int' }, ...SALES_COLS, money('Premios Pagados', 'paid'), money('Pend. de Pago', 'pending')],
    totals: ['bancas', 'tickets', 'sales', 'commission', 'net', 'prizes', 'result', 'paid', 'pending'],
    sql: `with x as (${PLAYS}), tk as (
            select t.banca_id, count(*)::int as tickets,
                   sum(case when t.status = 'paid' then t.prize_total else 0 end) as paid,
                   sum(case when t.status = 'valid' and t.prize_total > 0 then t.prize_total else 0 end) as pending
              from tickets t join bancas b on b.id = t.banca_id
             where b.consortium_id = $1 and t.status <> 'void' and t.business_date between $2 and $3 group by 1),
          pb as (select banca_id, sum(amount) as sales, sum(commission) as commission, sum(prize) as prizes from x group by 1)
          select g.name as "group", count(distinct b.id) filter (where pb.banca_id is not null)::int as bancas,
                 coalesce(sum(tk.tickets), 0)::int as tickets, coalesce(sum(pb.sales), 0) as sales, coalesce(sum(pb.commission), 0) as commission,
                 coalesce(sum(pb.prizes), 0) as prizes, coalesce(sum(tk.paid), 0) as paid, coalesce(sum(tk.pending), 0) as pending
            from bancas b join groups g on g.id = b.group_id left join pb on pb.banca_id = b.id left join tk on tk.banca_id = b.id
           where b.consortium_id = $1 ${BANCA_FILTER()}
           group by g.id order by g.name`,
    map: (x) => ({ group: x.group, bancas: x.bancas, tickets: x.tickets, ...salesRow(x), paid: +x.paid, pending: +x.pending }),
  },

  // ---------------------------------------------------------------- multi (varios consorcios)
  'resumido-ventas-multi': {
    title: 'Reporte de Resumido de Ventas (Multi Grupo)', filters: ['range'], multi: true,
    columns: [text('Consorcio', 'consortium'), { key: 'bancas', label: 'Bancas', type: 'int' }, ...SALES_COLS],
    totals: ['bancas', 'sales', 'commission', 'net', 'prizes', 'result'],
    sql: `with x as (${PLAYS_MULTI})
          select k.name as consortium, count(distinct x.banca_id)::int as bancas,
                 sum(x.amount) as sales, sum(x.commission) as commission, sum(x.prize) as prizes
            from x join consortiums k on k.id = x.consortium_id group by k.id order by k.name`,
    map: (x) => ({ consortium: x.consortium, bancas: x.bancas, ...salesRow(x) }),
  },
  'resumido-general-multi': {
    title: 'Reporte de Resumido General (Multi)', filters: ['range'], multi: true,
    columns: [text('Consorcio', 'consortium'), { key: 'tickets', label: 'Tickets', type: 'int' }, ...SALES_COLS, money('Gastos', 'expenses'), money('Utilidad', 'profit')],
    totals: ['tickets', 'sales', 'commission', 'net', 'prizes', 'result', 'expenses', 'profit'],
    sql: `with x as (${PLAYS_MULTI}),
          pk as (select consortium_id, count(distinct ticket_id)::int as tickets, sum(amount) as sales, sum(commission) as commission, sum(prize) as prizes from x group by 1),
          gk as (select c.consortium_id, sum(m.amount) as expenses from collector_moves m join collectors c on c.id = m.collector_id
                  where c.consortium_id = any($1::int[]) and m.action = 'gasto' and m.status = 'approved' and m.business_date between $2 and $3 group by 1)
          select k.name as consortium, coalesce(pk.tickets, 0) as tickets, coalesce(pk.sales, 0) as sales, coalesce(pk.commission, 0) as commission,
                 coalesce(pk.prizes, 0) as prizes, coalesce(gk.expenses, 0) as expenses
            from consortiums k left join pk on pk.consortium_id = k.id left join gk on gk.consortium_id = k.id
           where k.id = any($1::int[]) order by k.name`,
    map: (x) => { const o = { consortium: x.consortium, tickets: x.tickets, ...salesRow(x), expenses: +x.expenses }; o.profit = o.result - o.expenses; return o; },
  },
  'ventas-por-dia-multi': {
    title: 'Reporte Detallado Ventas por Día (Multi Grupo)', filters: ['range'], multi: true,
    columns: [text('Fecha', 'date'), text('Consorcio', 'consortium'), ...SALES_COLS],
    totals: ['sales', 'commission', 'net', 'prizes', 'result'],
    sql: `with x as (${PLAYS_MULTI})
          select to_char(x.business_date, 'DD-MM-YYYY') as date, k.name as consortium,
                 sum(x.amount) as sales, sum(x.commission) as commission, sum(x.prize) as prizes
            from x join consortiums k on k.id = x.consortium_id group by x.business_date, k.id order by x.business_date, k.name`,
    map: (x) => ({ date: x.date, consortium: x.consortium, ...salesRow(x) }),
  },
  'ventas-por-ruta-multi': {
    title: 'Resumen Ventas por Ruta Recolección (Multi Grupo)', filters: ['range'], multi: true,
    columns: [text('Consorcio', 'consortium'), text('Ruta', 'route'), { key: 'bancas', label: 'Bancas', type: 'int' }, ...SALES_COLS],
    totals: ['bancas', 'sales', 'commission', 'net', 'prizes', 'result'],
    sql: `with x as (${PLAYS_MULTI})
          select k.name as consortium, coalesce(r.name, 'Sin Ruta') as route, count(distinct b.id)::int as bancas,
                 sum(x.amount) as sales, sum(x.commission) as commission, sum(x.prize) as prizes
            from x join consortiums k on k.id = x.consortium_id join bancas b on b.id = x.banca_id left join routes r on r.id = b.route_id
           group by k.id, r.id, r.name order by k.name, route`,
    map: (x) => ({ consortium: x.consortium, route: x.route, bancas: x.bancas, ...salesRow(x) }),
  },

  // ---------------------------------------------------------------- administrativos de balance (se calculan en admin.js)
  'balance-corte': {
    title: 'Reporte Administrativo Balance al Corte', filters: ['to', 'group', 'route'],
    columns: [text('Sucursal', 'banca'), text('Grupo', 'group'), money('Balance Anterior', 'prev'), money('Ventas', 'sales'), money('Gastos', 'expenses'), money('Pagado', 'paid'), money('Recibido', 'received'), money('Balance', 'balance')],
    totals: ['prev', 'sales', 'expenses', 'paid', 'received', 'balance'],
  },
  'balance-dia': {
    title: 'Reporte Administrativo Balance por Día', filters: ['range', 'group', 'banca'],
    columns: [text('Fecha', 'date'), money('Balance Anterior', 'prev'), money('Ventas', 'sales'), money('Gastos', 'expenses'), money('Pagado', 'paid'), money('Recibido', 'received'), money('Balance', 'balance')],
    totals: ['sales', 'expenses', 'paid', 'received'],
  },
  'balance-dia-actual': {
    title: 'Reporte Administrativo Balance por Día Actual', filters: ['group', 'route'],
    columns: [text('Sucursal', 'banca'), text('Grupo', 'group'), money('Balance Anterior', 'prev'), money('Ventas', 'sales'), money('Gastos', 'expenses'), money('Pagado', 'paid'), money('Recibido', 'received'), money('Balance', 'balance'), { key: 'daysSince', label: 'Días sin Cuadrar', type: 'int' }],
    totals: ['prev', 'sales', 'expenses', 'paid', 'received', 'balance'],
  },
  'mayor-general': {
    title: 'Reporte Administrativo Mayor General Cuenta', filters: ['range', 'account'],
    columns: [text('Fecha', 'date'), text('Responsable', 'who'), text('Descripción', 'desc'), money('Débito', 'debit'), money('Crédito', 'credit'), money('Saldo', 'saldo')],
    totals: ['debit', 'credit'],
  },
  'estado-resultado-mad': {
    title: 'Reporte de Estado de Resultados MAD', filters: ['range', 'group'],
    columns: [text('Mes', 'month'), money('Ventas', 'sales'), money('Comisiones', 'commission'), money('Premios', 'prizes'), money('Utilidad Bruta', 'gross'), money('Gastos', 'expenses'), money('Salarios', 'salaries'), money('Utilidad Neta', 'net'), money('Acumulado', 'acc')],
    totals: ['sales', 'commission', 'prizes', 'gross', 'expenses', 'salaries', 'net'],
    sql: `with x as (${PLAYS} and ($4::int is null or g.id = $4) and ($5::int is null or b.id = $5) and ($6::int is null or b.route_id = $6)),
          m as (select generate_series(date_trunc('month', $2::date), date_trunc('month', $3::date), interval '1 month')::date as m)
          select to_char(m.m, 'MM-YYYY') as month,
                 (select coalesce(sum(amount), 0) from x where date_trunc('month', x.business_date) = m.m) as sales,
                 (select coalesce(sum(commission), 0) from x where date_trunc('month', x.business_date) = m.m) as commission,
                 (select coalesce(sum(prize), 0) from x where date_trunc('month', x.business_date) = m.m) as prizes,
                 (select coalesce(sum(mv.amount), 0) from collector_moves mv join collectors c on c.id = mv.collector_id
                   where c.consortium_id = $1 and mv.action = 'gasto' and mv.status = 'approved' and mv.business_date between $2 and $3
                     and date_trunc('month', mv.business_date) = m.m) as expenses,
                 (select coalesce(sum(amount), 0) from transfers where consortium_id = $1 and to_kind = 'empleado' and voided_at is null
                     and business_date between $2 and $3 and date_trunc('month', business_date) = m.m) as salaries
            from m order by m.m`,
    rows: (raw) => {
      let acc = 0;
      return raw.map((x) => {
        const o = { month: x.month, sales: +x.sales, commission: +x.commission, prizes: +x.prizes, expenses: +x.expenses, salaries: +x.salaries };
        o.gross = o.sales - o.commission - o.prizes; o.net = o.gross - o.expenses - o.salaries; acc += o.net; o.acc = acc;
        for (const k of Object.keys(o)) if (k !== 'month') o[k] = Math.round(o[k] * 100) / 100;
        return o;
      });
    },
  },
  'recargas': {
    title: 'Reporte de Recargas', filters: ['range', 'group', 'banca'],
    columns: [text('Fecha', 'date'), text('Sucursal', 'banca'), text('Compañía', 'operator'), text('Teléfono', 'phone'), money('Monto', 'amount'), money('Comisión', 'commission'), money('Neto', 'net'), text('Estatus', 'status')],
    totals: ['amount', 'commission', 'net'],
    sql: `select to_char(r.created_at at time zone '${TZ}', 'DD-MM-YYYY HH12:MI AM') as date, b.code || ' - ' || b.name as banca, o.name as operator,
                 r.phone, r.amount, r.commission, r.status
            from recharges r join bancas b on b.id = r.banca_id join groups g on g.id = b.group_id join recharge_operators o on o.id = r.operator_id
           where r.consortium_id = $1 and r.business_date between $2 and $3 ${BANCA_FILTER()}
           order by r.id desc limit 5000`,
    map: (x) => {
      const ok = ['pending', 'done'].includes(x.status);
      return { date: x.date, banca: x.banca, operator: x.operator, phone: x.phone, amount: ok ? +x.amount : 0, commission: ok ? +x.commission : 0,
        net: ok ? x.amount - x.commission : 0, status: { pending: 'Pendiente', done: 'Aplicada', failed: 'Fallida', void: 'Anulada' }[x.status] };
    },
  },
};
