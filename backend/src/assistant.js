// Asistente de IA para el administrador (panel y WhatsApp).
// SOLO CONSULTA: sus herramientas leen datos; no puede aprobar, pagar, anular ni cambiar nada.
import { q, TZ } from './db.js';
import { AI_DOMAINS } from './results-reader.js';

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const isoDate = (v, today) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : today);

const TOOLS = [
  { name: 'ventas_por_banca', description: 'Ventas, premios y resultado (ventas − premios) de cada banca en una fecha. Opcional: código de banca o nombre de grupo.',
    input_schema: { type: 'object', properties: { fecha: { type: 'string', description: 'YYYY-MM-DD; si falta, hoy' }, banca: { type: 'string' }, grupo: { type: 'string' }, consorcio: { type: 'string' } } } },
  { name: 'bancas_en_perdida', description: 'Bancas cuyo resultado del día (ventas − premios) es negativo.',
    input_schema: { type: 'object', properties: { fecha: { type: 'string' }, consorcio: { type: 'string' } } } },
  { name: 'numeros_mas_jugados', description: 'Números más jugados (monto total) en una fecha, opcionalmente de una lotería.',
    input_schema: { type: 'object', properties: { fecha: { type: 'string' }, loteria: { type: 'string', description: 'nombre de la lotería' }, cantidad: { type: 'integer' }, consorcio: { type: 'string' } } } },
  { name: 'resultados_del_dia', description: 'Resultados de la pizarra (1ro, 2do, 3ro) de cada lotería en una fecha, y los pendientes de aprobar.',
    input_schema: { type: 'object', properties: { fecha: { type: 'string' }, consorcio: { type: 'string' } } } },
  { name: 'balance_banca', description: 'Balance de una banca a una fecha (como en Monitorear Balance): anterior, ventas netas, gastos, pagado, recibido y balance.',
    input_schema: { type: 'object', properties: { banca: { type: 'string', description: 'código o nombre' }, fecha: { type: 'string' }, consorcio: { type: 'string' } }, required: ['banca'] } },
];

async function scope(ctx, consorcio) {
  if (consorcio && ctx.isSuper) {
    const k = (await q('select id, name from consortiums where lower(name) like $1 order by id limit 1', [`%${String(consorcio).toLowerCase()}%`])).rows[0];
    if (!k) throw new Error(`No encontré el consorcio "${consorcio}"`);
    return k.id;
  }
  return ctx.cid;
}

async function runTool(name, input, ctx) {
  const today = (await q('select (now() at time zone $1)::date::text as d', [TZ])).rows[0].d;
  const fecha = isoDate(input.fecha, today);
  const cid = await scope(ctx, input.consorcio);
  if (name === 'ventas_por_banca' || name === 'bancas_en_perdida') {
    const rows = (await q(
      `select b.code, b.name, g.name as grupo,
              coalesce(sum(t.total) filter (where t.status <> 'void'), 0) as ventas,
              coalesce(sum(t.prize_total) filter (where t.status <> 'void'), 0) as premios,
              count(t.id) filter (where t.status <> 'void')::int as tickets
         from bancas b join groups g on g.id = b.group_id
         left join tickets t on t.banca_id = b.id and t.business_date = $2
        where b.consortium_id = $1
          and ($3::text is null or b.code = $3 or lower(b.name) like '%' || lower($3) || '%')
          and ($4::text is null or lower(g.name) like '%' || lower($4) || '%')
        group by b.id, g.name order by b.code`,
      [cid, fecha, input.banca || null, input.grupo || null],
    )).rows.map((x) => ({ banca: `${x.code} - ${x.name}`, grupo: x.grupo, tickets: x.tickets, ventas: r2(x.ventas), premios: r2(x.premios), resultado: r2(x.ventas - x.premios) }));
    const list = name === 'bancas_en_perdida' ? rows.filter((x) => x.resultado < 0) : rows;
    return { fecha, bancas: list.slice(0, 60), total_ventas: r2(list.reduce((a, x) => a + x.ventas, 0)), total_premios: r2(list.reduce((a, x) => a + x.premios, 0)) };
  }
  if (name === 'numeros_mas_jugados') {
    const rows = (await q(
      `select p.number, p.play_type, l.name as loteria, sum(p.amount) as monto, count(*)::int as jugadas
         from ticket_plays p join tickets t on t.id = p.ticket_id join bancas b on b.id = t.banca_id join lotteries l on l.id = p.lottery_id
        where b.consortium_id = $1 and t.business_date = $2 and t.status <> 'void'
          and ($3::text is null or lower(l.name) like '%' || lower($3) || '%')
        group by 1, 2, 3 order by monto desc limit $4`,
      [cid, fecha, input.loteria || null, Math.min(30, Math.max(1, Number(input.cantidad) || 10))],
    )).rows.map((x) => ({ numero: x.number.match(/../g).join('-'), tipo: x.play_type, loteria: x.loteria, monto: r2(x.monto), jugadas: x.jugadas }));
    return { fecha, numeros: rows };
  }
  if (name === 'resultados_del_dia') {
    const rows = (await q(
      `select l.name, d.b1, d.b2, d.b3,
              (select s.b1 || '-' || s.b2 || '-' || s.b3 from result_suggestions s where s.business_date = $2 and s.lottery_id = l.id and s.status = 'pending' order by s.method desc limit 1) as pendiente
         from lotteries l left join daily_results d on d.lottery_id = l.id and d.business_date = $2 and d.consortium_id = $1
        where l.active order by l.sort, l.close_time`, [cid, fecha],
    )).rows.map((x) => ({ loteria: x.name, resultado: x.b1 ? `${x.b1}-${x.b2}-${x.b3}` : null, pendiente_de_aprobar: x.b1 ? null : x.pendiente }));
    return { fecha, loterias: rows };
  }
  if (name === 'balance_banca') {
    const b = (await q(`select id from bancas where consortium_id = $1 and (code = $2 or lower(name) like '%' || lower($2) || '%') order by code limit 1`, [cid, String(input.banca || '')])).rows[0];
    if (!b) return { error: `No encontré la banca "${input.banca}"` };
    const rows = await ctx.branchBalances(cid, fecha, { bancaId: b.id });
    return { fecha, ...rows[0] };
  }
  return { error: `Herramienta desconocida: ${name}` };
}

const SYSTEM = (ctx, today) => `Eres el asistente de DObet, el sistema de un consorcio de lotería en República Dominicana. Hoy es ${today}.
Responde en español, corto y claro, como para leer en el celular. Usa RD$ para dinero.
Para datos del sistema usa SIEMPRE las herramientas; no inventes cifras. Para resultados oficiales que no estén en la pizarra puedes buscar en internet solo en: ${AI_DOMAINS.join(', ')}, y di de dónde lo sacaste.
Solo puedes CONSULTAR. Si te piden aprobar, pagar, anular, cambiar resultados o cualquier modificación, explica que eso se hace en el panel o con los botones de WhatsApp.
${ctx.isSuper ? 'El usuario es el superadministrador: puede preguntar por otro consorcio indicando su nombre en el campo "consorcio".' : ''}`;

/**
 * Conversa con Claude usando las herramientas de consulta.
 * history: [{role:'user'|'assistant', content:'texto'}] (lo último es la pregunta)
 */
export async function askAssistant(history, ctx, { fetchFn = globalThis.fetch, model } = {}) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('La IA no está activada: falta ANTHROPIC_API_KEY en Render');
  const today = (await q('select (now() at time zone $1)::date::text as d', [TZ])).rows[0].d;
  const messages = history.slice(-12).map((m) => ({ role: m.role, content: String(m.content).slice(0, 2000) }));
  const tools = [...TOOLS,
    { type: 'web_search_20250305', name: 'web_search', max_uses: 2, allowed_domains: AI_DOMAINS },
    { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 3, allowed_domains: AI_DOMAINS }];
  for (let turn = 0; turn < 6; turn++) {
    const res = await fetchFn('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: model || 'claude-haiku-5-5', max_tokens: 1200, system: SYSTEM(ctx, today), tools, messages }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `La IA respondió ${res.status}`);
    messages.push({ role: 'assistant', content: data.content });
    const calls = (data.content || []).filter((c) => c.type === 'tool_use');
    if (data.stop_reason !== 'tool_use' || !calls.length) {
      return (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim() || 'No tengo respuesta para eso.';
    }
    const results = [];
    for (const c of calls) {
      let out;
      try { out = await runTool(c.name, c.input || {}, ctx); } catch (e) { out = { error: e.message }; }
      results.push({ type: 'tool_result', tool_use_id: c.id, content: JSON.stringify(out).slice(0, 12000) });
    }
    messages.push({ role: 'user', content: results });
  }
  return 'La consulta fue muy larga. Intente con una pregunta más específica.';
}
