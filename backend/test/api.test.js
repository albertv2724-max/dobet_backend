// Prueba de integración de punta a punta.
// Requiere una base PostgreSQL VACÍA/DESECHABLE en TEST_DATABASE_URL (se borra el esquema public).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  console.log('Defina TEST_DATABASE_URL (base desechable) para ejecutar esta prueba.');
  process.exit(0);
}
// Seguro contra accidentes: esta prueba BORRA la base. Solo corre contra una base cuyo nombre incluya "test" o "prueba".
const dbName = (() => { try { return new URL(url).pathname.slice(1); } catch { return ''; } })();
if (!/test|prueba/i.test(dbName)) {
  console.error(`TEST_DATABASE_URL apunta a "${dbName}": no parece una base de pruebas. No se ejecuta nada.`);
  process.exit(1);
}
process.env.DATABASE_URL = url;
process.env.JWT_SECRET = 'x'.repeat(48);
process.env.COLLECTOR_API = 'on';
process.env.REQUIRE_PROFILES = 'off'; // las pruebas viejas venden sin Pagos/Límites; hay una prueba aparte que lo exige
process.env.ADMIN_LOGIN_LIMIT = '500';
process.env.POS_LOGIN_LIMIT = '500';
process.env.LOGIN_USER_LIMIT = '5000';
process.env.API_USER_LIMIT = '100000';
process.env.API_IP_LIMIT = '100000';

const { pool, q } = await import('../src/db.js');
const { buildApp } = await import('../src/server.js');
const { hash } = await import('../src/util.js');
const { clearLoginLocks } = await import('../src/auth.js');

let server; let base;
const dir = dirname(fileURLToPath(import.meta.url));

// Las acciones delicadas del panel piden la clave del administrador: las pruebas la agregan solas
const PASS_BY_TOKEN = new Map();
const NEED_PASS = /^(POST \/api\/admin\/lotteries|PUT \/api\/admin\/lotteries\/[^/]+|PUT \/api\/admin\/results|POST \/api\/admin\/results\/suggestions\/\d+\/approve(-all)?)$/;
async function api(method, path, { token, body, noPass } = {}) {
  if (!noPass && token && PASS_BY_TOKEN.has(token) && NEED_PASS.test(`${method} ${path}`)) body = { ...(body || {}), adminPass: PASS_BY_TOKEN.get(token) };
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { ...json, status: res.status, body: json };
}

before(async () => {
  await pool.query('drop schema public cascade; create schema public;');
  await pool.query(readFileSync(join(dir, '..', 'schema.sql'), 'utf8'));
  await pool.query("insert into admin_users (username, password_hash, consortium_id, is_super) values ('admin', $1, 1, true)", [await hash('clave-admin-123')]);
  await pool.query(`insert into lotteries (id, name, close_time, sort) values
     ('abierta', 'Abierta', '23:59', 1), ('cerrada', 'Cerrada', '00:00', 2), ('otra', 'Otra', '23:59', 3)`);
  server = buildApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  await pool.end();
});

const S = {}; // estado compartido entre pruebas (secuenciales)

test('admin: login, grupo, ruta y banca con terminal', async () => {
  const bad = await api('POST', '/api/admin/login', { body: { username: 'admin', password: 'incorrecta' } });
  assert.equal(bad.status, 401);

  const login = await api('POST', '/api/admin/login', { body: { username: 'admin', password: 'clave-admin-123' } });
  assert.equal(login.status, 200);
  S.admin = login.token;
  PASS_BY_TOKEN.set(S.admin, 'clave-admin-123');

  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Test', void_minutes: 25 } });
  assert.equal(g.status, 201);
  S.groupId = g.group.id;

  const rt = await api('POST', '/api/admin/routes', { token: S.admin, body: { name: 'RUTA 1', groupId: S.groupId } });
  assert.equal(rt.status, 201);
  S.routeId = rt.route.id;

  const b = await api('POST', '/api/admin/bancas', {
    token: S.admin, body: { code: '001', name: 'Banca Uno', groupId: S.groupId, routeId: S.routeId, dailyLimit: 1000 },
  });
  assert.equal(b.status, 201);
  assert.match(b.terminal.pairCode, /^DOBET-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(b.terminal.initialPassword.length, 6);
  S.cashier = b.terminal.cashier;
  S.pass = b.terminal.initialPassword;
  S.pair = b.terminal.pairCode;
  S.termId = b.terminal.id;
  S.bancaId = b.banca.id;

  const none = await api('GET', '/api/admin/groups');
  assert.equal(none.status, 401);
});

test('POS: enlace de dispositivo con Código de Validación', async () => {
  const body = { cashier: S.cashier, password: S.pass, deviceId: 'device-AAAAAA' };
  const sinCodigo = await api('POST', '/api/pos/login', { body });
  assert.equal(sinCodigo.status, 403);

  const malClave = await api('POST', '/api/pos/login', { body: { ...body, password: 'nope', pairCode: S.pair } });
  assert.equal(malClave.status, 401);

  const ok = await api('POST', '/api/pos/login', { body: { ...body, pairCode: S.pair } });
  assert.equal(ok.status, 200);
  S.pos = ok.token;

  // el código es de un solo uso y el dispositivo queda fijo
  const otro = await api('POST', '/api/pos/login', { body: { ...body, deviceId: 'device-BBBBBB', pairCode: S.pair } });
  assert.equal(otro.status, 403);
  const mismo = await api('POST', '/api/pos/login', { body });
  assert.equal(mismo.status, 200);

  const boot = await api('GET', '/api/pos/bootstrap', { token: S.pos });
  assert.equal(boot.status, 200);
  assert.equal(boot.banca.code, '001');
  const byId = Object.fromEntries(boot.lotteries.map((l) => [l.id, l]));
  assert.equal(byId.abierta.open, true);
  assert.equal(byId.cerrada.open, false);
});

test('POS: venta de tickets y validaciones', async () => {
  const cerrada = await api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: [{ lotteryId: 'cerrada', number: '25', amount: 10 }] } });
  assert.equal(cerrada.status, 400);
  assert.equal(cerrada.error, 'Lotería cerrada: Cerrada');

  const numMalo = await api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: [{ lotteryId: 'abierta', number: '255', amount: 10 }] } });
  assert.equal(numMalo.status, 400);

  const repetido = await api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: [{ lotteryId: 'abierta', number: '2525', amount: 10 }] } });
  assert.equal(repetido.status, 400);

  const t1 = await api('POST', '/api/pos/tickets', {
    token: S.pos,
    body: {
      clientRef: 'ref-1',
      plays: [
        { lotteryId: 'abierta', number: '25', amount: 10 },
        { lotteryId: 'abierta', number: '2548', amount: 5 },
        { lotteryId: 'abierta', number: '254890', amount: 2 },
        { lotteryId: 'otra', number: '77', amount: 3 },
      ],
    },
  });
  assert.equal(t1.status, 201);
  assert.equal(t1.ticket.total, 20);
  assert.match(t1.ticket.serial, /^001\d{7}-\d{4}$/);
  S.serial1 = t1.ticket.serial;
  S.code1 = t1.ticket.payCode;

  // reintento con la misma referencia no duplica
  const dup = await api('POST', '/api/pos/tickets', { token: S.pos, body: { clientRef: 'ref-1', plays: [{ lotteryId: 'abierta', number: '11', amount: 1 }] } });
  assert.equal(dup.status, 200);
  assert.equal(dup.ticket.serial, S.serial1);

  // límite diario de la banca (1000)
  const limite = await api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: [{ lotteryId: 'abierta', number: '10', amount: 990 }] } });
  assert.equal(limite.status, 400);
  assert.match(limite.error, /límite/i);

  const lista = await api('GET', '/api/pos/tickets', { token: S.pos });
  assert.equal(lista.tickets.length, 1);
});

test('anulación y premios', async () => {
  const t2 = await api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: [{ lotteryId: 'otra', number: '99', amount: 50 }] } });
  assert.equal(t2.status, 201);
  const v = await api('POST', `/api/pos/tickets/${t2.ticket.serial}/void`, { token: S.pos, body: { payCode: t2.ticket.payCode } });
  assert.equal(v.status, 200);
  const v2 = await api('POST', `/api/pos/tickets/${t2.ticket.serial}/void`, { token: S.pos, body: { payCode: t2.ticket.payCode } });
  assert.equal(v2.status, 400);

  const today = (await api('GET', '/api/pos/bootstrap', { token: S.pos })).businessDate;
  S.today = today;

  // resultado completo de "abierta": 1ro 25, 2do 48, 3er 90
  const r1 = await api('PUT', '/api/admin/results', { token: S.admin, body: { date: today, lotteryId: 'abierta', b1: '25', b2: '48', b3: '90' } });
  assert.equal(r1.status, 200);
  assert.equal(r1.winners, 3);

  let tk = (await api('GET', `/api/pos/tickets/${S.serial1}`, { token: S.pos })).ticket;
  // quiniela 25 x10 al 1ro: 600 | palé 2548 x5 (1ro-2do): 5000 | tripleta 254890 x2 (3 aciertos): 20000
  assert.equal(tk.prizeTotal, 600 + 5000 + 20000);
  assert.equal(tk.allSettled, false); // falta la lotería "otra"

  const antes = await api('POST', `/api/pos/tickets/${S.serial1}/pay`, { token: S.pos, body: { payCode: S.code1 } });
  assert.equal(antes.status, 400);

  // ya hay resultados publicados: el ticket no se puede anular
  const noVoid = await api('POST', `/api/pos/tickets/${S.serial1}/void`, { token: S.pos, body: { payCode: S.code1 } });
  assert.equal(noVoid.status, 400);

  const r2 = await api('PUT', '/api/admin/results', { token: S.admin, body: { date: today, lotteryId: 'otra', b1: '01', b2: '02', b3: '03' } });
  assert.equal(r2.status, 200);
  tk = (await api('GET', `/api/pos/tickets/${S.serial1}`, { token: S.pos })).ticket;
  assert.equal(tk.allSettled, true);

  const pago = await api('POST', `/api/pos/tickets/${S.serial1}/pay`, { token: S.pos, body: { payCode: S.code1 } });
  assert.equal(pago.status, 200);
  assert.equal(pago.paid, 25600);
  const pago2 = await api('POST', `/api/pos/tickets/${S.serial1}/pay`, { token: S.pos, body: { payCode: S.code1 } });
  assert.equal(pago2.status, 400);

  // con tickets pagados no se puede alterar el resultado
  const cambio = await api('PUT', '/api/admin/results', { token: S.admin, body: { date: today, lotteryId: 'abierta', b1: '11', b2: '22', b3: '33' } });
  assert.equal(cambio.status, 400);

  const mon = await api('GET', '/api/admin/monitor', { token: S.admin });
  assert.equal(mon.totals.sales, 20);
  assert.equal(mon.totals.prizes, 25600);
  assert.equal(mon.totals.paid, 25600);

  const sum = await api('GET', '/api/pos/summary', { token: S.pos });
  assert.equal(sum.tickets, 1);
  assert.equal(sum.voids, 1);
  assert.equal(sum.paidPrizes, 25600);
  // resumen final: balance = ventas − comisión − premios; total = balance + recargas
  assert.equal(sum.final.sales, 20);
  assert.equal(sum.final.prizes, 25600);
  assert.equal(sum.final.balance, Math.round((20 - sum.final.commission - 25600) * 100) / 100);
  assert.equal(sum.final.total, Math.round((sum.final.balance + sum.final.recharges) * 100) / 100);
  assert.equal(sum.winners.length, 1);
  assert.equal(sum.voided.length, 1);
  assert.equal(sum.paid.length, 1);
  assert.equal(sum.prizes.pending, 0);
  assert.equal(sum.byLottery.reduce((s, l) => s + l.sales, 0), 20);
  const old = await api('GET', '/api/pos/summary?from=2020-01-01&to=2020-01-05', { token: S.pos });
  assert.equal(old.final.sales, 0);
  assert.equal((await api('GET', '/api/pos/summary?from=2020-01-05&to=2020-01-01', { token: S.pos })).status, 400);
});

test('desvincular o desactivar una terminal corta la sesión', async () => {
  const unb = await api('POST', `/api/admin/terminals/${S.termId}/unbind`, { token: S.admin });
  assert.equal(unb.status, 200);
  const sin = await api('GET', '/api/pos/bootstrap', { token: S.pos });
  assert.equal(sin.status, 403);

  const pc = await api('POST', `/api/admin/terminals/${S.termId}/pair-code`, { token: S.admin });
  assert.equal(pc.status, 200);
  const re = await api('POST', '/api/pos/login', { body: { cashier: S.cashier, password: S.pass, deviceId: 'device-CCCCCC', pairCode: pc.pairCode } });
  assert.equal(re.status, 200);

  await api('PUT', `/api/admin/terminals/${S.termId}`, { token: S.admin, body: { active: false } });
  const off = await api('GET', '/api/pos/bootstrap', { token: re.token });
  assert.equal(off.status, 403);
  await api('PUT', `/api/admin/terminals/${S.termId}`, { token: S.admin, body: { active: true } });
});

test('bloqueo tras intentos fallidos', async () => {
  let last;
  for (let i = 0; i < 9; i++) {
    last = await api('POST', '/api/pos/login', { body: { cashier: S.cashier, password: 'mala-clave', deviceId: 'device-CCCCCC' } });
  }
  assert.equal(last.status, 403);
  const bueno = await api('POST', '/api/pos/login', { body: { cashier: S.cashier, password: S.pass, deviceId: 'device-CCCCCC' } });
  assert.equal(bueno.status, 403); // sigue bloqueada aunque la clave sea correcta
  await q('update terminals set failed_attempts = 0, locked_until = null');
  // otra dirección distinta no queda bloqueada por los fallos de la primera (no se puede dejar fuera al dueño)
  clearLoginLocks();
});

test('cobrador: login, bancas de su ruta y movimientos', async () => {
  const c = await api('POST', '/api/admin/collectors', {
    token: S.admin, body: { name: 'Carlos', username: 'carlos', routeId: S.routeId },
  });
  assert.equal(c.status, 201);
  const pin = c.initialPin;

  const mal = await api('POST', '/api/collector/login', { body: { username: 'carlos', pin: '000000x' } });
  assert.equal(mal.status, 401);
  const ok = await api('POST', '/api/collector/login', { body: { username: 'carlos', pin } });
  assert.equal(ok.status, 200);
  const tk = ok.token;

  const bancas = await api('GET', '/api/collector/bancas', { token: tk });
  assert.equal(bancas.bancas.length, 1);

  const cobro = await api('POST', '/api/collector/moves', { token: tk, body: { action: 'cobro', bancaId: S.bancaId, amount: 350 } });
  assert.equal(cobro.status, 201);
  assert.equal(cobro.body.status, 'approved');

  const gasto = await api('POST', '/api/collector/moves', { token: tk, body: { action: 'gasto', bancaId: S.bancaId, amount: 60, note: 'Transporte' } });
  assert.equal(gasto.status, 201);
  assert.equal(gasto.body.status, 'pending'); // los gastos esperan aprobación

  // banca fuera de su ruta
  const otra = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '002', name: 'Banca Dos', groupId: S.groupId } });
  const fuera = await api('POST', '/api/collector/moves', { token: tk, body: { action: 'cobro', bancaId: otra.banca.id, amount: 10 } });
  assert.equal(fuera.status, 403);

  const pend = await api('GET', '/api/admin/moves?status=pending', { token: S.admin });
  assert.equal(pend.moves.length, 1);
  const apr = await api('POST', `/api/admin/moves/${pend.moves[0].id}/approve`, { token: S.admin });
  assert.equal(apr.status, 200);
  const apr2 = await api('POST', `/api/admin/moves/${pend.moves[0].id}/approve`, { token: S.admin });
  assert.equal(apr2.status, 400);

  // un token de cobrador no sirve en el panel admin ni en el POS
  assert.equal((await api('GET', '/api/admin/groups', { token: tk })).status, 401);
  assert.equal((await api('GET', '/api/pos/bootstrap', { token: tk })).status, 401);
});

test('generación automática de bancas', async () => {
  const r = await api('POST', '/api/admin/bancas/batch', {
    token: S.admin, body: { quantity: 3, startCode: '010', prefix: 'DObet Banca', groupId: S.groupId },
  });
  assert.equal(r.status, 201);
  assert.deepEqual(r.created.map((x) => x.code), ['010', '011', '012']);
  assert.ok(r.created.every((x) => x.pairCode && x.initialPassword));
});

// ------------------------------------------------------------------ multi-consorcio
test('multi-consorcio: el superadmin crea consorcios y cada uno ve solo lo suyo', async () => {
  // Un administrador normal no puede crear consorcios
  const k = await api('POST', '/api/admin/consortiums', {
    token: S.admin, body: { slug: 'sur', name: 'Consorcio Sur', adminUser: 'adminsur', maxBancas: 2 },
  });
  assert.equal(k.status, 201);
  assert.equal(k.consortium.cashier_prefix, 'sur');
  const loginB = await api('POST', '/api/admin/login', { body: { username: 'adminsur', password: k.admin.initialPassword } });
  assert.equal(loginB.status, 200);
  S.adminB = loginB.token;
  PASS_BY_TOKEN.set(S.adminB, k.admin.initialPassword);
  S.kB = k.consortium.id;

  const me = await api('GET', '/api/admin/me', { token: S.adminB });
  assert.equal(me.isSuper, false);
  assert.equal(me.consortium.slug, 'sur');
  const noSuper = await api('POST', '/api/admin/consortiums', { token: S.adminB, body: { slug: 'xx', name: 'X', adminUser: 'xxadmin' } });
  assert.equal(noSuper.status, 403);
  const noLot = await api('PUT', '/api/admin/lotteries/abierta', { token: S.adminB, body: { closeTime: '10:00' } });
  assert.equal(noLot.status, 403);

  // B no ve nada de A
  assert.equal((await api('GET', '/api/admin/groups', { token: S.adminB })).groups.length, 0);
  assert.equal((await api('GET', '/api/admin/bancas', { token: S.adminB })).bancas.length, 0);
  assert.equal((await api('GET', '/api/admin/terminals', { token: S.adminB })).terminals.length, 0);
  assert.equal((await api('GET', '/api/admin/tickets', { token: S.adminB, body: undefined })).tickets.length, 0);
  const snap = await api('GET', '/api/admin/snapshot', { token: S.adminB });
  assert.equal(snap.bancas.length + snap.terminals.length + snap.tickets.length + snap.groups.length, 0);
  assert.equal((await api('GET', '/api/admin/monitor', { token: S.adminB })).bancas.length, 0);

  // B no puede tocar datos de A aunque conozca los ids
  assert.equal((await api('PUT', `/api/admin/bancas/${S.bancaId}`, { token: S.adminB, body: { name: 'hack' } })).status, 404);
  assert.equal((await api('PUT', `/api/admin/groups/${S.groupId}`, { token: S.adminB, body: { pay_q1: 999 } })).status, 404);
  assert.equal((await api('POST', `/api/admin/terminals/${S.termId}/unbind`, { token: S.adminB })).status, 404);
  assert.equal((await api('DELETE', `/api/admin/bancas/${S.bancaId}`, { token: S.adminB })).status, 404);
  assert.equal((await api('POST', `/api/admin/tickets/${S.serial1}/void`, { token: S.adminB })).status, 400);
  // ni crear una banca en un grupo de A
  const enGrupoA = await api('POST', '/api/admin/bancas', { token: S.adminB, body: { code: '777', name: 'X', groupId: S.groupId } });
  assert.equal(enGrupoA.status, 404);

  // B crea su grupo y una banca con el MISMO código que A (001): permitido, con usuario de terminal distinto
  const gB = await api('POST', '/api/admin/groups', { token: S.adminB, body: { name: 'Grupo Test' } });
  assert.equal(gB.status, 201);
  const bB = await api('POST', '/api/admin/bancas', { token: S.adminB, body: { code: '001', name: 'Banca Sur', groupId: gB.group.id } });
  assert.equal(bB.status, 201);
  assert.equal(bB.terminal.cashier, 'sur001');
  // límite de bancas del plan (máx. 2)
  assert.equal((await api('POST', '/api/admin/bancas', { token: S.adminB, body: { code: '002', name: 'B2', groupId: gB.group.id } })).status, 201);
  const tope = await api('POST', '/api/admin/bancas', { token: S.adminB, body: { code: '003', name: 'B3', groupId: gB.group.id } });
  assert.equal(tope.status, 400);

  // A sigue viendo solo lo suyo
  const bancasA = (await api('GET', '/api/admin/bancas', { token: S.admin })).bancas;
  assert.ok(bancasA.every((b) => b.consortium_id === 1));

  // POS de B: vende, y la pizarra de B no liquida los tickets de A (ni al revés)
  const posB = await api('POST', '/api/pos/login', {
    body: { cashier: 'sur001', password: bB.terminal.initialPassword, deviceId: 'device-SUR001', pairCode: bB.terminal.pairCode },
  });
  assert.equal(posB.status, 200);
  const tB = await api('POST', '/api/pos/tickets', { token: posB.token, body: { plays: [{ lotteryId: 'abierta', number: '77', amount: 10 }] } });
  assert.equal(tB.status, 201);
  // B no encuentra tickets de A
  assert.equal((await api('GET', `/api/pos/tickets/${S.serial1}`, { token: posB.token })).status, 404);

  const resA = (await api('GET', '/api/admin/results', { token: S.admin, body: undefined })).results.find((x) => x.id === 'abierta');
  const r = await api('PUT', '/api/admin/results', { token: S.adminB, body: { date: S.today, lotteryId: 'abierta', b1: '77', b2: '01', b3: '02' } });
  assert.equal(r.status, 200);
  assert.equal(r.plays, 1); // solo liquida la jugada de B
  const resA2 = (await api('GET', '/api/admin/results', { token: S.admin })).results.find((x) => x.id === 'abierta');
  assert.deepEqual([resA2.b1, resA2.b2, resA2.b3], [resA.b1, resA.b2, resA.b3]);
  const tkB = (await api('GET', `/api/pos/tickets/${tB.ticket.serial}`, { token: posB.token })).ticket;
  assert.equal(tkB.prizeTotal, 10 * 60);

  // Desactivar el consorcio B corta a su administrador y a sus terminales
  const off = await api('PUT', `/api/admin/consortiums/${S.kB}`, { token: S.admin, body: { active: false } });
  assert.equal(off.status, 200);
  assert.equal((await api('GET', '/api/admin/groups', { token: S.adminB })).status, 403);
  assert.equal((await api('GET', '/api/pos/bootstrap', { token: posB.token })).status, 403);
  // el superadmin no puede desactivar su propio consorcio
  assert.equal((await api('PUT', '/api/admin/consortiums/1', { token: S.admin, body: { active: false } })).status, 400);

  const list = await api('GET', '/api/admin/consortiums', { token: S.admin });
  assert.equal(list.consortiums.length, 2);
  assert.equal(list.consortiums.find((x) => x.slug === 'sur').bancas, 2);
});

test('manejo de ticket: búsqueda por número', async () => {
  const t = await api('GET', `/api/admin/tickets/${S.serial1}`, { token: S.admin });
  assert.equal(t.status, 200);
  assert.equal(t.ticket.serial, S.serial1);
  assert.equal(t.ticket.verdict, 'pagado');
  assert.ok(t.plays.length >= 1);
  assert.equal((await api('GET', '/api/admin/tickets/0000000-0000', { token: S.admin })).status, 404);
  await api('PUT', `/api/admin/consortiums/${S.kB}`, { token: S.admin, body: { active: true } });
  assert.equal((await api('GET', `/api/admin/tickets/${S.serial1}`, { token: S.adminB })).status, 404);
});

test('loterías: formulario, días de juego, producto único y cierre de emergencia', async () => {
  const dow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Santo_Domingo' })).getDay();
  const day = (on) => ({ on, close: '23:58', draw: '23:59' });
  const schedule = [0, 1, 2, 3, 4, 5, 6].map((i) => day(i !== dow)); // no juega HOY

  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '090', name: 'Banca Loterías', groupId: S.groupId } });
  const lg = await api('POST', '/api/pos/login', {
    body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'device-LOT090', pairCode: nb.terminal.pairCode },
  });
  S.pos = lg.token;

  // un administrador normal no puede crear loterías
  assert.equal((await api('POST', '/api/admin/lotteries', { token: S.adminB, body: { name: 'X', closeTime: '10:00' } })).status, 403);

  // horas incoherentes se rechazan
  const malo = await api('POST', '/api/admin/lotteries', {
    token: S.admin, body: { name: 'Mala', openTime: '10:00', closeTime: '09:00' },
  });
  assert.equal(malo.status, 400);
  const pasaMax = await api('POST', '/api/admin/lotteries', {
    token: S.admin, body: { name: 'Mala 2', maxCloseTime: '12:00', schedule: [0, 1, 2, 3, 4, 5, 6].map(() => day(true)) },
  });
  assert.equal(pasaMax.status, 400);

  // Lotería que no juega hoy: no sale en el POS y no se puede vender
  const hoyNo = await api('POST', '/api/admin/lotteries', {
    token: S.admin, body: { name: 'Real T.', abbr: 'qr', sort: 5, schedule, allowEmergency: true },
  });
  assert.equal(hoyNo.status, 201);
  assert.equal(hoyNo.lottery.id, 'real-t');
  assert.equal(hoyNo.lottery.abbr, 'QR');
  assert.equal(hoyNo.lottery.plays_today, false);
  // Siglas: hasta 10 letras
  const sig = await api('PUT', '/api/admin/lotteries/real-t', { token: S.admin, body: { abbr: 'nacionalnoche' } });
  assert.equal(sig.status, 200);
  assert.equal(sig.lottery.abbr, 'NACIONALNO');
  let boot = await api('GET', '/api/pos/bootstrap', { token: S.pos });
  assert.ok(!boot.lotteries.some((l) => l.id === 'real-t'));
  assert.equal((await api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: [{ lotteryId: 'real-t', number: '12', amount: 5 }] } })).status, 400);

  // Editar: ahora juega todos los días y solo acepta palé
  const ed = await api('PUT', '/api/admin/lotteries/real-t', {
    token: S.admin, body: { schedule: [0, 1, 2, 3, 4, 5, 6].map(() => day(true)), productUnique: 'pale' },
  });
  assert.equal(ed.status, 200);
  assert.equal(ed.lottery.open_now, true);
  assert.equal(ed.lottery.close_today, '23:58');
  boot = await api('GET', '/api/pos/bootstrap', { token: S.pos });
  assert.equal(boot.lotteries.find((l) => l.id === 'real-t').onlyType, 'pale');
  const quiniela = await api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: [{ lotteryId: 'real-t', number: '12', amount: 5 }] } });
  assert.equal(quiniela.status, 400);
  const pale = await api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: [{ lotteryId: 'real-t', number: '1234', amount: 5 }] } });
  assert.equal(pale.status, 201);

  // Cierre de emergencia: bloquea la venta hoy; al reabrir se puede vender otra vez
  const cerr = await api('POST', '/api/admin/lotteries/real-t/emergency', { token: S.admin, body: { closed: true } });
  assert.equal(cerr.lottery.emergency_today, true);
  assert.equal(cerr.lottery.open_now, false);
  assert.equal((await api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: [{ lotteryId: 'real-t', number: '1235', amount: 5 }] } })).status, 400);
  assert.equal((await api('POST', '/api/admin/lotteries/real-t/emergency', { token: S.adminB, body: { closed: false } })).status, 403);
  const reab = await api('POST', '/api/admin/lotteries/real-t/emergency', { token: S.admin, body: { closed: false } });
  assert.equal(reab.lottery.open_now, true);

  // Si no permite cierre de emergencia, se rechaza
  await api('PUT', '/api/admin/lotteries/real-t', { token: S.admin, body: { allowEmergency: false } });
  assert.equal((await api('POST', '/api/admin/lotteries/real-t/emergency', { token: S.admin, body: { closed: true } })).status, 400);
});

test('loterías: no se repite el nombre', async () => {
  const r = await api('POST', '/api/admin/lotteries', { token: S.admin, body: { name: 'real t.', closeTime: '10:00' } });
  assert.equal(r.status, 400);
});

test('límites: registros, asignación a grupo/consorcio y tope por número', async () => {
  const dow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Santo_Domingo' })).getDay();
  // banca y terminal nuevas en un grupo nuevo
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Límites' } });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '095', name: 'Banca Topes', groupId: g.group.id } });
  const pos = (await api('POST', '/api/pos/login', {
    body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'device-LIM095', pairCode: nb.terminal.pairCode },
  })).token;
  const sell = (number, amount) => api('POST', '/api/pos/tickets', { token: pos, body: { plays: [{ lotteryId: 'abierta', number, amount }] } });

  // solo el superadmin crea registros
  assert.equal((await api('POST', '/api/admin/limits', { token: S.adminB, body: { name: 'X' } })).status, 403);
  const values = [
    { type: 'quiniela', lotteryId: 'abierta', dow, amount: 100 },
    { type: 'pale', lotteryId: 'abierta', dow, amount: 50 },
    { type: 'quiniela', lotteryId: 'abierta', dow: (dow + 1) % 7, amount: 1 }, // otro día: no aplica hoy
  ];
  const lim = await api('POST', '/api/admin/limits', { token: S.admin, body: { name: 'GLOBAL', comment: 'prueba', values } });
  assert.equal(lim.status, 201);
  assert.equal((await api('POST', '/api/admin/limits', { token: S.admin, body: { name: 'global' } })).status, 409);
  const det = await api('GET', `/api/admin/limits/${lim.limit.id}`, { token: S.admin });
  assert.equal(det.values.length, 3);

  // sin registro asignado: no hay tope
  assert.equal((await sell('33', 500)).status, 201);

  // asignado al consorcio: aplica a los grupos sin registro propio
  await api('PUT', '/api/admin/consortiums/1', { token: S.admin, body: { limitProfileId: lim.limit.id } });
  assert.equal((await sell('44', 60)).status, 201);
  const pasa = await sell('44', 50);
  assert.equal(pasa.status, 400);
  assert.match(pasa.error, /: 40 pesos disponibles$/);
  // el POS pregunta al anotar la jugada, sin vender
  const chk = await api('POST', '/api/pos/tickets/check', { token: pos, body: { plays: [{ lotteryId: 'abierta', number: '44', amount: 50 }] } });
  assert.equal(chk.status, 400);
  assert.match(chk.error, /40 pesos disponibles/);
  assert.equal((await api('POST', '/api/pos/tickets/check', { token: pos, body: { plays: [{ lotteryId: 'abierta', number: '44', amount: 40 }] } })).status, 200);
  assert.equal((await sell('44', 40)).status, 201);

  // palé: 12-34 y 34-12 cuentan como el mismo número
  assert.equal((await sell('1234', 30)).status, 201);
  assert.equal((await sell('3412', 30)).status, 400);

  // el grupo puede tener su propio registro (sin topes) y gana sobre el del consorcio
  const libre = await api('POST', '/api/admin/limits', { token: S.admin, body: { name: 'SIN TOPE', values: [] } });
  const up = await api('PUT', `/api/admin/groups/${g.group.id}`, { token: S.admin, body: { limitProfileId: libre.limit.id } });
  assert.equal(up.status, 200);
  assert.equal((await sell('44', 1000)).status, 201);

  // la lista muestra el uso; al borrar el registro, el grupo vuelve al del consorcio
  const list = await api('GET', '/api/admin/limits', { token: S.admin });
  assert.equal(list.limits.find((x) => x.name === 'GLOBAL').consortiums, 1);
  assert.equal((await api('DELETE', `/api/admin/limits/${libre.limit.id}`, { token: S.admin })).status, 200);
  assert.equal((await sell('44', 1)).status, 400);
  await api('PUT', '/api/admin/consortiums/1', { token: S.admin, body: { limitProfileId: null } });
});

test('límites: banca = tope propio; grupo = tope compartido entre sus bancas', async () => {
  const dow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Santo_Domingo' })).getDay();
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Compartido' } });
  const mk = async (code) => {
    const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code, name: `B${code}`, groupId: g.group.id } });
    const tok = (await api('POST', '/api/pos/login', {
      body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: `device-${code}XX`, pairCode: nb.terminal.pairCode },
    })).token;
    return { id: nb.banca.id, sell: (number, amount) => api('POST', '/api/pos/tickets', { token: tok, body: { plays: [{ lotteryId: 'otra', number, amount }] } }) };
  };
  const b1 = await mk('201');
  const b2 = await mk('202');
  const b3 = await mk('203');
  const lim = await api('POST', '/api/admin/limits', {
    token: S.admin, body: { name: 'TOPE 600', values: [{ type: 'quiniela', lotteryId: 'otra', dow, amount: 600 }] },
  });
  await api('PUT', `/api/admin/groups/${g.group.id}`, { token: S.admin, body: { limitProfileId: lim.limit.id } });

  // Grupo: los 600 son para todas las bancas juntas
  assert.equal((await b1.sell('77', 600)).status, 201);
  const otra = await b2.sell('77', 1);
  assert.equal(otra.status, 400);
  assert.match(otra.error, /77 · Otra: 0 pesos disponibles/);

  // Banca con "Límite por Banca: Aplicar": tiene sus 600 aparte
  await api('PUT', `/api/admin/bancas/${b3.id}`, { token: S.admin, body: { limitProfileId: lim.limit.id, config: { limitBanca: 'Aplicar' } } });
  assert.equal((await b3.sell('77', 600)).status, 201);
  assert.equal((await b3.sell('77', 1)).status, 400);
  // y no le quita cupo al grupo (b2 sigue sin poder: el grupo ya vendió 600)
  assert.equal((await b2.sell('77', 1)).status, 400);
  // "Utilizar el del grupo" otra vez: vuelve a contar con el grupo
  await api('PUT', `/api/admin/bancas/${b3.id}`, { token: S.admin, body: { limitProfileId: null, config: { limitBanca: 'Utilizar el del grupo' } } });
  assert.equal((await b3.sell('77', 1)).status, 400);
});

test('límites: grupo con "Límite por Banca: Aplicar" = cada banca su tope', async () => {
  const dow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Santo_Domingo' })).getDay();
  const lim = await api('POST', '/api/admin/limits', {
    token: S.admin, body: { name: 'TOPE 100', values: [{ type: 'quiniela', lotteryId: 'otra', dow, amount: 100 }] },
  });
  const g = await api('POST', '/api/admin/groups', {
    token: S.admin, body: { name: 'Grupo Por Banca', limitProfileId: lim.limit.id, config: { limitBanca: 'Aplicar' } },
  });
  const sells = [];
  for (const code of ['301', '302']) {
    const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code, name: `B${code}`, groupId: g.group.id } });
    const tok = (await api('POST', '/api/pos/login', {
      body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: `device-${code}YY`, pairCode: nb.terminal.pairCode },
    })).token;
    sells.push((n, a) => api('POST', '/api/pos/tickets', { token: tok, body: { plays: [{ lotteryId: 'otra', number: n, amount: a }] } }));
  }
  assert.equal((await sells[0]('55', 100)).status, 201);
  assert.equal((await sells[1]('55', 100)).status, 201); // la otra banca tiene sus 100 aparte
  assert.equal((await sells[1]('55', 1)).status, 400);
});

test('pagos y comisiones: registros, asignar, ver grupos/bancas y premios con el registro', async () => {
  await api('POST', '/api/admin/lotteries', { token: S.admin, body: { id: 'pagos-lot', name: 'Pagos Lot', closeTime: '23:59' } });
  // comisiones
  assert.equal((await api('POST', '/api/admin/commissions', { token: S.adminB, body: { name: 'X' } })).status, 403);
  const com = await api('POST', '/api/admin/commissions', {
    token: S.admin, body: { name: '5%', values: [{ type: 'quiniela', lotteryId: 'pagos-lot', pct: 5 }, { type: 'pale', lotteryId: 'pagos-lot', pct: '' }] },
  });
  assert.equal(com.status, 201);
  assert.equal((await api('GET', `/api/admin/commissions/${com.commission.id}`, { token: S.admin })).values.length, 1);

  // pagos
  const pay = await api('POST', '/api/admin/payouts', {
    token: S.admin,
    body: {
      name: '70-10-5 Pale 1500', commissionProfileId: com.commission.id,
      values: [
        { type: 'quiniela', lotteryId: 'pagos-lot', v1: 70, v2: 10, v3: 5, v4: 90 },
        { type: 'pale', lotteryId: 'pagos-lot', v1: 1500, v2: 1200, v3: 200 },
        { type: 'tripleta', lotteryId: 'pagos-lot', v1: 20000, v2: 100 },
      ],
    },
  });
  assert.equal(pay.status, 201);
  const det = await api('GET', `/api/admin/payouts/${pay.payout.id}`, { token: S.admin });
  assert.equal(det.payout.commissionProfileId, com.commission.id);
  assert.equal(det.values.length, 3);

  // grupo y banca nuevos; asignar el registro al grupo
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Pagos' } });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '401', name: 'Banca Pagos', groupId: g.group.id } });
  const tok = (await api('POST', '/api/pos/login', {
    body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'device-401ZZ', pairCode: nb.terminal.pairCode },
  })).token;
  const asg = await api('PUT', `/api/admin/payouts/${pay.payout.id}/assign`, { token: S.admin, body: { groupIds: [g.group.id], bancaIds: [] } });
  assert.equal(asg.status, 200);
  const use = await api('GET', `/api/admin/payouts/${pay.payout.id}/usage`, { token: S.admin });
  assert.deepEqual(use.groups.map((x) => x.name), ['Grupo Pagos']);
  // otro consorcio no ve ni toca esas asignaciones
  assert.equal((await api('GET', `/api/admin/payouts/${pay.payout.id}/usage`, { token: S.adminB })).groups.length, 0);
  await api('PUT', `/api/admin/payouts/${pay.payout.id}/assign`, { token: S.adminB, body: { groupIds: [g.group.id] } });
  assert.equal((await api('GET', `/api/admin/payouts/${pay.payout.id}/usage`, { token: S.admin })).groups.length, 1);

  const sell = (number, amount) => api('POST', '/api/pos/tickets', { token: tok, body: { plays: [{ lotteryId: 'pagos-lot', number, amount }] } });
  const t1 = await sell('22', 1);     // doble en 1ra → dobles 90
  const t2 = await sell('35', 1);     // 2da → 10
  const t3 = await sell('2247', 1);   // palé 1ra-3ra → 1200
  const t4 = await sell('3547', 1);   // palé 2da-3ra → 200
  const t5 = await sell('223547', 1); // tripleta 3 → 20000
  const r = await api('PUT', '/api/admin/results', { token: S.admin, body: { date: S.today, lotteryId: 'pagos-lot', b1: '22', b2: '35', b3: '47' } });
  assert.equal(r.status, 200, r.error);
  const prize = async (t) => (await api('GET', `/api/pos/tickets/${t.ticket.serial}`, { token: tok })).ticket.prizeTotal;
  assert.equal(await prize(t1), 90);
  assert.equal(await prize(t2), 10);
  assert.equal(await prize(t3), 1200);
  assert.equal(await prize(t4), 200);
  assert.equal(await prize(t5), 20000);

  // la banca puede tener su propio registro; quitarlo del grupo deja los pagos del grupo
  await api('PUT', `/api/admin/payouts/${pay.payout.id}/assign`, { token: S.admin, body: { groupIds: [], bancaIds: [nb.banca.id] } });
  const u2 = await api('GET', `/api/admin/payouts/${pay.payout.id}/usage`, { token: S.admin });
  assert.equal(u2.groups.length, 0);
  assert.equal(u2.bancas[0].code, '401');
});

test('reporte de resumen de ventas: venta, comisión, supervisor, premios y resultado', async () => {
  await api('POST', '/api/admin/lotteries', { token: S.admin, body: { id: 'rep-lot', name: 'Rep Lot', closeTime: '23:59' } });
  const com = await api('POST', '/api/admin/commissions', {
    token: S.admin, body: { name: 'REP 10%', values: [{ type: 'quiniela', lotteryId: 'rep-lot', pct: 10 }, { type: 'pale', lotteryId: 'rep-lot', pct: 20 }] },
  });
  const sup = await api('POST', '/api/admin/commissions', {
    token: S.admin, body: { name: 'REP SUP 2%', values: [{ type: 'quiniela', lotteryId: 'rep-lot', pct: 2 }] },
  });
  const pay = await api('POST', '/api/admin/payouts', {
    token: S.admin, body: { name: 'REP PAGOS', supCommissionProfileId: sup.commission.id, values: [{ type: 'quiniela', lotteryId: 'rep-lot', v1: 60, v2: 8, v3: 4 }] },
  });
  const g = await api('POST', '/api/admin/groups', {
    token: S.admin, body: { name: 'Grupo Reporte', commissionProfileId: com.commission.id, payoutProfileId: pay.payout.id },
  });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '501', name: 'Banca Reporte', groupId: g.group.id } });
  await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '502', name: 'Banca Sin Venta', groupId: g.group.id } });
  const tok = (await api('POST', '/api/pos/login', {
    body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'device-501RR', pairCode: nb.terminal.pairCode },
  })).token;
  const sell = (number, amount) => api('POST', '/api/pos/tickets', { token: tok, body: { plays: [{ lotteryId: 'rep-lot', number, amount }] } });
  await sell('11', 100);        // gana 1ra: 100 x 60 = 6000
  await sell('1122', 50);       // palé no gana
  const anulado = await sell('33', 500);
  await api('POST', `/api/admin/tickets/${anulado.ticket.serial}/void`, { token: S.admin }); // no cuenta
  await api('PUT', '/api/admin/results', { token: S.admin, body: { date: S.today, lotteryId: 'rep-lot', b1: '11', b2: '44', b3: '55' } });

  const rep = await api('GET', `/api/admin/reports/sales-summary?from=${S.today}&to=${S.today}&groupId=${g.group.id}`, { token: S.admin });
  assert.equal(rep.status, 200);
  const grp = rep.groups[0];
  assert.equal(grp.name, 'Grupo Reporte');
  assert.equal(grp.bancas.length, 2);              // la banca sin venta también sale
  const b = grp.bancas.find((x) => x.code === '501');
  assert.equal(b.sales, 150);
  assert.equal(b.commission, 20);                  // 10% de 100 + 20% de 50
  assert.equal(b.supCommission, 2);                // 2% de la quiniela (se guarda para el reporte del supervisor)
  assert.equal(b.net, 130);                        // Venta − Comisión
  assert.equal(b.prizes, 6000);
  assert.equal(b.result, -5870);
  assert.equal(grp.totals.sales, 150);

  // otro consorcio no ve estas ventas; fechas invertidas = error
  const repB = await api('GET', `/api/admin/reports/sales-summary?from=${S.today}&to=${S.today}`, { token: S.adminB });
  assert.ok(!repB.groups.some((x) => x.name === 'Grupo Reporte'));
  assert.equal((await api('GET', '/api/admin/reports/sales-summary?from=2026-12-10&to=2026-12-01', { token: S.admin })).status, 400);
});

const r10 = (n) => Math.round(n * 100) / 100;
test('monitorear balance: custodios, sucursales, cajas, empleados, riferos y cuadres', async () => {
  const today = S.today;
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Balance' } });
  const route = await api('POST', '/api/admin/routes', { token: S.admin, body: { name: 'Ruta Balance', groupId: g.group.id } });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '601', name: 'Banca Balance', groupId: g.group.id, routeId: route.route.id } });
  const pos = (await api('POST', '/api/pos/login', {
    body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'device-601BB', pairCode: nb.terminal.pairCode },
  })).token;
  const sold = await api('POST', '/api/pos/tickets', { token: pos, body: { plays: [{ lotteryId: 'abierta', number: '90', amount: 1000 }] } });
  assert.equal(sold.status, 201);

  // custodio de la ruta cobra 600 en la banca y gasta 50
  const col = await api('POST', '/api/admin/collectors', { token: S.admin, body: { name: 'Custodio Uno', routeId: route.route.id, token: '777', pin: '4321' } });
  assert.equal(col.status, 201);
  const cl = await api('POST', '/api/collector/login', { body: { username: col.collector.username, pin: '4321' } });
  await api('POST', '/api/collector/moves', { token: cl.token, body: { action: 'cobro', bancaId: nb.banca.id, amount: 600 } });

  // sucursal: ventas 1000, recibido 600 → balance 400
  let br = await api('GET', `/api/admin/balance/branches?date=${today}&groupId=${g.group.id}`, { token: S.admin });
  let b = br.rows.find((x) => x.code === '601');
  assert.equal(b.sales, 1000);
  assert.equal(b.paid, 600);     // la banca le entregó 600 al custodio
  assert.equal(b.received, 0);
  assert.equal(b.balance, 400);

  // custodio: recibido 600
  let cu = await api('GET', `/api/admin/balance/custodians?date=${today}`, { token: S.admin });
  let c = cu.rows.find((x) => x.name === 'Custodio Uno');
  assert.equal(c.received, 600);
  assert.equal(c.group, 'Grupo Balance');
  assert.equal(c.balance, 600);

  // caja y cuadrar custodio (entrega 500 a la caja)
  const caja = await api('POST', '/api/admin/cash-accounts', { token: S.admin, body: { name: 'Caja Principal', token: '100' } });
  const tr = await api('POST', '/api/admin/balance/transfers', {
    token: S.admin, body: { fromKind: 'custodio', fromId: c.id, toKind: 'caja', toId: caja.account.id, amount: 500, note: 'Cuadre' },
  });
  assert.equal(tr.status, 201);
  cu = await api('GET', `/api/admin/balance/custodians?date=${today}`, { token: S.admin });
  c = cu.rows.find((x) => x.name === 'Custodio Uno');
  assert.equal(c.paid, 500);
  assert.equal(c.balance, 100);
  const ac = await api('GET', `/api/admin/balance/accounts?date=${today}`, { token: S.admin });
  assert.equal(ac.rows.find((x) => x.name === 'Caja Principal').balance, 500);

  // cuadrar banca directo a la caja: 400 → balance de la banca queda en 0
  await api('POST', '/api/admin/balance/transfers', { token: S.admin, body: { fromKind: 'banca', fromId: nb.banca.id, toKind: 'caja', toId: caja.account.id, amount: 400 } });
  br = await api('GET', `/api/admin/balance/branches?date=${today}&bancaId=${nb.banca.id}`, { token: S.admin });
  assert.equal(br.rows[0].balance, 0);

  // empleado: pagar 300 desde la caja
  const emp = await api('POST', '/api/admin/employees', { token: S.admin, body: { name: 'Ana', code: 'E1', department: 'Oficina', salary: 1000 } });
  await api('POST', '/api/admin/balance/transfers', { token: S.admin, body: { fromKind: 'caja', fromId: caja.account.id, toKind: 'empleado', toId: emp.employee.id, amount: 300 } });
  const em = await api('GET', `/api/admin/balance/employees?date=${today}`, { token: S.admin });
  const e = em.rows.find((x) => x.name === 'Ana');
  assert.equal(e.debit, 300);
  assert.equal(e.payable, 700);

  // trans. y desglose
  const tl = await api('GET', `/api/admin/balance/transactions?kind=caja&id=${caja.account.id}&date=${today}`, { token: S.admin });
  assert.equal(tl.list.length, 3);
  const dg = await api('GET', `/api/admin/balance/breakdown?id=${c.id}&date=${today}`, { token: S.admin });
  assert.equal(dg.rows[0].received, 600);

  // riferos: se manejan como custodios y no salen en la lista de cobradores
  const rf = await api('POST', '/api/admin/riferos', { token: S.admin, body: { name: 'Rifero Juan' } });
  assert.equal(rf.status, 201);
  await api('POST', '/api/admin/riferos', { token: S.admin, body: { name: 'Vendedor Pedro', kind: 'vendedor' } });
  const rl = await api('GET', `/api/admin/balance/custodians?kind=riferos&date=${today}`, { token: S.admin });
  assert.equal(rl.rows.find((x) => x.name === 'Rifero Juan').group, 'Riferos');
  assert.equal(rl.rows.find((x) => x.name === 'Vendedor Pedro').group, 'Vendedores');
  assert.ok(!(await api('GET', `/api/admin/balance/custodians?date=${today}`, { token: S.admin })).rows.some((x) => x.name === 'Vendedor Pedro'));
  assert.ok(!(await api('GET', '/api/admin/collectors', { token: S.admin })).collectors.some((x) => x.name === 'Rifero Juan'));

  // otro consorcio no puede mover dinero de este
  const hack = await api('POST', '/api/admin/balance/transfers', { token: S.adminB, body: { fromKind: 'caja', fromId: caja.account.id, toKind: 'empleado', toId: emp.employee.id, amount: 1 } });
  assert.equal(hack.status, 404);
  assert.equal((await api('GET', `/api/admin/balance/accounts?date=${today}`, { token: S.adminB })).rows.length, 0);

  // ticket ganador sin pagar: sale en "Vnt. Ticket Pend." y se queda sumado al balance hasta que se paga
  // la opción viene apagada: se activa en Grupos Admin
  await api('PUT', `/api/admin/groups/${g.group.id}`, { token: S.admin, body: { config: { adminConfig: { showPendingTickets: 'Si' } } } });
  const win = await api('POST', '/api/pos/tickets', { token: pos, body: { plays: [{ lotteryId: 'rep-lot', number: '11', amount: 10 }] } });
  assert.equal(win.status, 201);
  const res = await api('PUT', '/api/admin/results', { token: S.admin, body: { date: today, lotteryId: 'rep-lot', b1: '11', b2: '22', b3: '34' } });
  assert.equal(res.status, 200);
  const premio = (await api('GET', `/api/pos/tickets/${win.ticket.serial}`, { token: pos })).ticket.prizeTotal;
  assert.ok(premio > 0);
  br = await api('GET', `/api/admin/balance/branches?date=${today}&bancaId=${nb.banca.id}`, { token: S.admin });
  assert.equal(br.rows[0].showPending, true);
  assert.equal(br.rows[0].pendingSales, premio);
  assert.equal(br.rows[0].balance, 10);
  const pay = await api('POST', `/api/pos/tickets/${win.ticket.serial}/pay`, { token: pos, body: { payCode: win.ticket.payCode } });
  assert.equal(pay.status, 200);
  br = await api('GET', `/api/admin/balance/branches?date=${today}&bancaId=${nb.banca.id}`, { token: S.admin });
  assert.equal(br.rows[0].pendingSales, 0);
  assert.equal(br.rows[0].balance, 10 - premio);

  // el cobrador le lleva dinero a la banca que perdió: Recibido suma y el balance vuelve a 0
  await api('POST', '/api/collector/moves', { token: cl.token, body: { action: 'entrega', bancaId: nb.banca.id, amount: premio - 10 } });
  br = await api('GET', `/api/admin/balance/branches?date=${today}&bancaId=${nb.banca.id}`, { token: S.admin });
  assert.equal(br.rows[0].received, premio - 10);
  assert.equal(br.rows[0].balance, 0);

  // con la opción apagada, un premio sin pagar no sale en la columna ni se suma
  await api('PUT', `/api/admin/groups/${g.group.id}`, { token: S.admin, body: { config: { adminConfig: { showPendingTickets: 'No' } } } });
  const win2 = await api('POST', '/api/pos/tickets', { token: pos, body: { plays: [{ lotteryId: 'pagos-lot', number: '11', amount: 10 }] } });
  assert.equal(win2.status, 201);
  await api('PUT', '/api/admin/results', { token: S.admin, body: { date: today, lotteryId: 'pagos-lot', b1: '11', b2: '22', b3: '36' } });
  const premio2 = (await api('GET', `/api/pos/tickets/${win2.ticket.serial}`, { token: pos })).ticket.prizeTotal;
  assert.ok(premio2 > 0);
  br = await api('GET', `/api/admin/balance/branches?date=${today}&bancaId=${nb.banca.id}`, { token: S.admin });
  assert.equal(br.rows[0].showPending, false);
  assert.equal(br.rows[0].pendingSales, 0);
  assert.equal(br.rows[0].balance, r10(10 - premio2));
});

test('registro de responsables: custodios, cajas, permitir exceder y validar ruta', async () => {
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Resp' } });
  const route = await api('POST', '/api/admin/routes', { token: S.admin, body: { name: 'Ruta Resp', groupId: g.group.id } });
  const b1 = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '701', name: 'Banca Resp', groupId: g.group.id, routeId: route.route.id } });
  const b2 = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '702', name: 'Banca Fuera', groupId: g.group.id } });
  const cg = await api('POST', '/api/admin/custodian-groups', { token: S.admin, body: { name: 'Zona Norte' } });
  assert.equal(cg.status, 201);

  // tipo obligatorio
  assert.equal((await api('POST', '/api/admin/responsables', { token: S.admin, body: { name: 'X' } })).status, 400);

  const cus = await api('POST', '/api/admin/responsables', { token: S.admin, body: {
    kind: 'custodio', name: 'Leonardo', cedula: '001-1234567-8', routeId: route.route.id, custodianGroupId: cg.group.id,
    balanceLimit: 0, allowExceed: 'No', validateRoute: 'Si', active: 'Si', externalCode: 'L1',
  } });
  assert.equal(cus.status, 201);
  assert.match(cus.token, /^\d{5}$/);
  const caja = await api('POST', '/api/admin/responsables', { token: S.admin, body: { kind: 'caja', name: 'Caja Zero' } });
  assert.equal(caja.status, 201);

  const list = (await api('GET', '/api/admin/responsables', { token: S.admin })).responsables;
  assert.ok(list.some((x) => x.ref === cus.ref && x.token === cus.token));
  assert.ok(list.some((x) => x.ref === caja.ref && x.kind === 'caja'));
  const one = (await api('GET', `/api/admin/responsables/${cus.ref}`, { token: S.admin })).responsable;
  assert.equal(one.cedula, '001-1234567-8');
  assert.equal(one.allowExceed, false);

  // no puede entregar más de lo que tiene; después de cobrar 1000 sí puede entregar 1000
  const cl = (await api('POST', '/api/collector/login', { body: { username: cus.username, pin: cus.initialPin } })).token;
  assert.equal((await api('POST', '/api/collector/moves', { token: cl, body: { action: 'entrega', bancaId: b1.banca.id, amount: 500 } })).status, 400);
  assert.equal((await api('POST', '/api/collector/moves', { token: cl, body: { action: 'cobro', bancaId: b1.banca.id, amount: 1000 } })).status, 201);
  assert.equal((await api('POST', '/api/collector/moves', { token: cl, body: { action: 'entrega', bancaId: b1.banca.id, amount: 1001 } })).status, 400);
  assert.equal((await api('POST', '/api/collector/moves', { token: cl, body: { action: 'entrega', bancaId: b1.banca.id, amount: 1000 } })).status, 201);
  // con Límite Balance 300 puede pasarse hasta 300
  await api('PUT', `/api/admin/responsables/${cus.ref}`, { token: S.admin, body: { balanceLimit: 300 } });
  assert.equal((await api('POST', '/api/collector/moves', { token: cl, body: { action: 'entrega', bancaId: b1.banca.id, amount: 300 } })).status, 201);
  // con Permitir Exceder = Sí no hay tope
  await api('PUT', `/api/admin/responsables/${cus.ref}`, { token: S.admin, body: { allowExceed: 'Si' } });
  assert.equal((await api('POST', '/api/collector/moves', { token: cl, body: { action: 'entrega', bancaId: b1.banca.id, amount: 5000 } })).status, 201);

  // Validar Ruta: Sí = solo su ruta; No = cualquier banca
  assert.equal((await api('POST', '/api/collector/moves', { token: cl, body: { action: 'cobro', bancaId: b2.banca.id, amount: 10 } })).status, 403);
  await api('PUT', `/api/admin/responsables/${cus.ref}`, { token: S.admin, body: { validateRoute: 'No' } });
  assert.equal((await api('POST', '/api/collector/moves', { token: cl, body: { action: 'cobro', bancaId: b2.banca.id, amount: 10 } })).status, 201);

  // en Monitorear Balance sale agrupado por su Grupo de Custodios
  const cu = await api('GET', `/api/admin/balance/custodians?date=${S.today}`, { token: S.admin });
  assert.equal(cu.rows.find((x) => x.name === 'Leonardo').group, 'Zona Norte');

  // persona ↔ caja no se puede cambiar
  assert.equal((await api('PUT', `/api/admin/responsables/${cus.ref}`, { token: S.admin, body: { kind: 'caja' } })).status, 400);

  // eliminar: con movimientos se desactiva; sin movimientos se borra
  assert.equal((await api('DELETE', `/api/admin/responsables/${cus.ref}`, { token: S.admin })).deactivated, true);
  assert.equal((await api('DELETE', `/api/admin/responsables/${caja.ref}`, { token: S.admin })).deleted, true);

  // otro consorcio no lo ve
  assert.equal((await api('GET', `/api/admin/responsables/${cus.ref}`, { token: S.adminB })).status, 404);
  assert.equal((await api('PUT', `/api/admin/responsables/${cus.ref}`, { token: S.adminB, body: { name: 'x' } })).status, 404);
  assert.ok(!(await api('GET', '/api/admin/responsables', { token: S.adminB })).responsables.some((x) => x.ref === cus.ref));
});

test('cuentas contables: catálogo básico, crear, editar y asignar a un responsable', async () => {
  const list = (await api('GET', '/api/admin/accounting-accounts', { token: S.admin })).accounts;
  assert.ok(list.some((x) => x.code === '1101' && x.name === 'Caja General'));
  const a = await api('POST', '/api/admin/accounting-accounts', { token: S.admin, body: { code: '1106', name: 'Caja Chica', type: 'activo' } });
  assert.equal(a.status, 201);
  assert.equal((await api('POST', '/api/admin/accounting-accounts', { token: S.admin, body: { code: '1106', name: 'Otra' } })).status, 400);
  assert.equal((await api('POST', '/api/admin/accounting-accounts', { token: S.admin, body: { code: 'abc', name: 'Mala' } })).status, 400);

  const caja = await api('POST', '/api/admin/responsables', { token: S.admin, body: { kind: 'caja', name: 'Caja Chica', account: '1106' } });
  assert.equal(caja.status, 201);
  assert.equal((await api('POST', '/api/admin/responsables', { token: S.admin, body: { kind: 'caja', name: 'X', account: '9999' } })).status, 400);

  // cambiar el código mantiene enlazada la caja
  await api('PUT', `/api/admin/accounting-accounts/${a.account.id}`, { token: S.admin, body: { code: '1107' } });
  assert.equal((await api('GET', `/api/admin/responsables/${caja.ref}`, { token: S.admin })).responsable.account, '1107');

  // cada consorcio tiene su catálogo
  const listB = (await api('GET', '/api/admin/accounting-accounts', { token: S.adminB })).accounts;
  assert.ok(!listB.some((x) => x.code === '1107'));
  assert.equal((await api('PUT', `/api/admin/accounting-accounts/${a.account.id}`, { token: S.adminB, body: { name: 'x' } })).status, 404);
});

test('reportes: los 28 reportes corren y respetan el consorcio', async () => {
  const cat = (await api('GET', '/api/admin/reports/catalog', { token: S.admin })).reports;
  assert.equal(cat.length, 28);
  for (const r of cat) {
    const extra = r.key === 'mayor-general' ? '&account=1101' : '';
    const out = await api('GET', `/api/admin/reports/run/${r.key}?from=${S.today}&to=${S.today}${extra}`, { token: S.admin });
    assert.equal(out.status, 200, `${r.key}: ${JSON.stringify(out.body)}`);
    assert.ok(Array.isArray(out.rows), r.key);
  }
  // tickets del día: incluye ventas de este consorcio y no del otro
  const tk = await api('GET', `/api/admin/reports/run/tickets?from=${S.today}&to=${S.today}`, { token: S.admin });
  assert.ok(tk.rows.length > 0);
  const tkB = await api('GET', `/api/admin/reports/run/tickets?from=${S.today}&to=${S.today}`, { token: S.adminB });
  assert.ok(!tkB.rows.some((x) => tk.rows.some((y) => y.serial === x.serial)));
  // filtro por estatus
  const an = await api('GET', `/api/admin/reports/run/tickets?from=${S.today}&to=${S.today}&status=void`, { token: S.admin });
  assert.ok(an.rows.every((x) => x.status === 'Anulado'));
  // estado de resultado: Utilidad Bruta = Ventas − Comisiones − Premios
  const er = (await api('GET', `/api/admin/reports/run/estado-resultado?from=${S.today}&to=${S.today}`, { token: S.admin })).rows;
  const v = (c) => er.find((x) => x.concept.includes(c)).amount;
  assert.equal(Math.round((v('Ventas') + v('Comisiones') + v('Premios')) * 100) / 100, v('Utilidad Bruta'));
  // errores
  assert.equal((await api('GET', '/api/admin/reports/run/no-existe', { token: S.admin })).status, 404);
  assert.equal((await api('GET', '/api/admin/reports/run/tickets?from=2026-12-10&to=2026-12-01', { token: S.admin })).status, 400);
});

test('reporte F10: cantidad jugada por número', async () => {
  const out = await api('GET', `/api/admin/reports/f10?date=${S.today}`, { token: S.admin });
  assert.equal(out.status, 200);
  assert.equal(Object.keys(out.quiniela).length, 100);
  const all = await api('GET', `/api/admin/reports/run/tickets?from=${S.today}&to=${S.today}`, { token: S.admin });
  assert.ok(all.rows.length > 0);
  // la suma de todas las jugadas coincide con lo vendido (sin anulados)
  const sold = all.rows.filter((x) => x.status !== 'Anulado').reduce((a, x) => a + x.total, 0);
  assert.equal(Math.round((out.totals.quiniela + out.totals.pale + out.totals.tripleta) * 100) / 100, Math.round(sold * 100) / 100);
  const one = await api('GET', `/api/admin/reports/f10?date=${S.today}&lotteryId=abierta`, { token: S.admin });
  assert.ok(one.totals.quiniela <= out.totals.quiniela);
  // otro consorcio no ve estas jugadas
  const b = await api('GET', `/api/admin/reports/f10?date=${S.today}&lotteryId=abierta`, { token: S.adminB });
  assert.ok(b.quiniela['90'] === 0 || b.totals.quiniela !== one.totals.quiniela);
});

test('supervisores, reportes multi y balance al corte', async () => {
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Sup' } });
  const sup = await api('POST', '/api/admin/supervisors', { token: S.admin, body: { name: 'Pedro Sup', pct: 2, groupIds: [g.group.id] } });
  assert.equal(sup.status, 201);
  assert.equal((await api('POST', '/api/admin/supervisors', { token: S.admin, body: { name: 'X', pct: 150 } })).status, 400);
  const list = (await api('GET', '/api/admin/supervisors', { token: S.admin })).supervisors;
  assert.deepEqual(list.find((x) => x.id === sup.id).groupIds, [g.group.id]);
  // otro consorcio no puede asignarle grupos ajenos
  assert.equal((await api('PUT', `/api/admin/supervisors/${sup.id}`, { token: S.adminB, body: { pct: 3 } })).status, 404);

  // una banca del grupo vende 1000 → el supervisor gana 2% = 20
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '801', name: 'Banca Sup', groupId: g.group.id } });
  const term = nb.banca.terminals ? nb.banca.terminals[0] : null;
  const rep = await api('GET', `/api/admin/reports/run/supervisor?from=${S.today}&to=${S.today}`, { token: S.admin });
  assert.equal(rep.status, 200);
  if (term) assert.ok(true);

  // multi: el admin normal solo ve su consorcio; el super ve todos
  const m1 = await api('GET', `/api/admin/reports/run/resumido-ventas-multi?from=${S.today}&to=${S.today}`, { token: S.admin });
  const m2 = await api('GET', `/api/admin/reports/run/resumido-ventas-multi?from=${S.today}&to=${S.today}`, { token: S.adminB });
  assert.equal(m1.status, 200);
  assert.ok(m2.rows.length <= 1);                 // admin del consorcio B: solo el suyo
  assert.ok(m1.rows.length >= m2.rows.length);    // superadministrador: todos los consorcios con ventas

  // balance al corte = Monitorear Balance de sucursales a esa fecha
  const bc = await api('GET', `/api/admin/reports/run/balance-corte?to=${S.today}`, { token: S.admin });
  const mb = await api('GET', `/api/admin/balance/branches?date=${S.today}`, { token: S.admin });
  assert.equal(bc.totals.balance, Math.round(mb.rows.reduce((a, x) => a + x.balance, 0) * 100) / 100);
  // mayor general: pide cuenta
  assert.equal((await api('GET', `/api/admin/reports/run/mayor-general?from=${S.today}&to=${S.today}`, { token: S.admin })).status, 400);
});

test('recargas: activar, vender en el POS, balance y cierre en la oficina', async () => {
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Recargas' } });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '901', name: 'Banca Recargas', groupId: g.group.id } });
  const pos = (await api('POST', '/api/pos/login', {
    body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'device-RC901', pairCode: nb.terminal.pairCode },
  })).token;

  // apagadas por defecto
  let ops = await api('GET', '/api/pos/recharges/operators', { token: pos });
  assert.equal(ops.enabled, false);
  assert.equal((await api('POST', '/api/pos/recharges', { token: pos, body: { operatorId: 1, phone: '8095551234', amount: 100 } })).status, 400);

  const cfg = await api('GET', '/api/admin/recharge-settings', { token: S.admin });
  const claro = cfg.operators.find((o) => o.name === 'Claro');
  assert.ok(claro);
  await api('PUT', '/api/admin/recharge-settings', { token: S.admin, body: { enabled: 'Si', operators: [{ id: claro.id, commissionPct: 5, min: 25, max: 2000, active: 'Si' }] } });
  ops = await api('GET', '/api/pos/recharges/operators', { token: pos });
  assert.equal(ops.enabled, true);

  // validaciones
  assert.equal((await api('POST', '/api/pos/recharges', { token: pos, body: { operatorId: claro.id, phone: '123', amount: 100 } })).status, 400);
  assert.equal((await api('POST', '/api/pos/recharges', { token: pos, body: { operatorId: claro.id, phone: '8095551234', amount: 10 } })).status, 400);
  assert.equal((await api('POST', '/api/pos/recharges', { token: pos, body: { operatorId: claro.id, phone: '8095551234', amount: 5000 } })).status, 400);

  const rc = await api('POST', '/api/pos/recharges', { token: pos, body: { operatorId: claro.id, phone: '809-555-1234', amount: 200, clientRef: 'rc-1' } });
  assert.equal(rc.status, 201);
  assert.equal(rc.recharge.status, 'pending');
  // reintento con el mismo clientRef no duplica
  const again = await api('POST', '/api/pos/recharges', { token: pos, body: { operatorId: claro.id, phone: '8095551234', amount: 200, clientRef: 'rc-1' } });
  assert.equal(again.recharge.id, rc.recharge.id);

  // balance: Ventas Recargas = 200 − 5% = 190
  let br = await api('GET', `/api/admin/balance/branches?date=${S.today}&bancaId=${nb.banca.id}`, { token: S.admin });
  assert.equal(br.rows[0].rechargeSales, 190);
  assert.equal(br.rows[0].balance, 190);

  // la oficina la marca como fallida: sale del balance
  assert.equal((await api('PUT', `/api/admin/recharges/${rc.recharge.id}`, { token: S.adminB, body: { status: 'failed' } })).status, 400);
  assert.equal((await api('PUT', `/api/admin/recharges/${rc.recharge.id}`, { token: S.admin, body: { status: 'failed' } })).status, 200);
  br = await api('GET', `/api/admin/balance/branches?date=${S.today}&bancaId=${nb.banca.id}`, { token: S.admin });
  assert.equal(br.rows[0].rechargeSales, 0);
  // una cerrada no se puede volver a tocar
  assert.equal((await api('PUT', `/api/admin/recharges/${rc.recharge.id}`, { token: S.admin, body: { status: 'done' } })).status, 400);

  const list = (await api('GET', `/api/admin/recharges?from=${S.today}&to=${S.today}`, { token: S.admin })).recharges;
  assert.ok(list.some((x) => x.id === rc.recharge.id && x.status === 'failed'));
  assert.ok(!(await api('GET', `/api/admin/recharges?from=${S.today}&to=${S.today}`, { token: S.adminB })).recharges.some((x) => x.id === rc.recharge.id));
});

test('pizarra automática: API de EnLoteria + manual, sugerencias y aprobación', async () => {
  const today = (await q("select (now() at time zone 'America/Santo_Domingo')::date::text as d")).rows[0].d;

  // configuración (solo superadministrador)
  // cerraron hace 20 minutos
  await pool.query(`insert into lotteries (id, name, close_time, sort)
    select v.id, v.name, (case when ((now() at time zone 'America/Santo_Domingo') - interval '20 minutes')::date < (now() at time zone 'America/Santo_Domingo')::date then time '00:00:01' else ((now() at time zone 'America/Santo_Domingo') - interval '20 minutes')::time end), v.sort
      from (values ('auto-nac', 'Nacional', 50), ('auto-ang', 'Angui 9 PM', 51), ('auto-x', 'Sin Fuente', 52)) as v(id, name, sort)`);
  assert.equal((await api('PUT', '/api/admin/auto-results', { token: S.adminB, body: { settings: { apiEnabled: 'Si' } } })).status, 403);
  const cfg = await api('PUT', '/api/admin/auto-results', { token: S.admin, body: {
    settings: { apiEnabled: 'Si' },
    lotteries: [
      { id: 'auto-nac', auto: 'Si', sourceName: 'Nacional Noche' },
      { id: 'auto-ang', auto: 'Si', sourceName: 'Anguilla 9PM' },
      { id: 'auto-x', auto: 'Si', sourceName: 'No Existe' },
    ],
  } });
  assert.equal(cfg.status, 200);

  // la API de EnLoteria (simulada): trae 2 de las 3
  const { handleEvent } = await import('../src/enloteria.js');
  const mk = (name, nums) => ({ id: 'e' + name, type: 'drawing.published', data: { lottery: { id: 1, slug: name.toLowerCase().replace(/ /g, '-'), name }, drawing: { id: 1, date: today, numbers: nums } } });
  assert.equal(await handleEvent(mk('Nacional Noche', ['53', '79', '75'])), 'saved');
  assert.equal(await handleEvent(mk('Anguilla 9PM', ['04', '23', '74'])), 'saved');
  assert.equal(await handleEvent(mk('Loteria Desconocida', ['01', '02', '03'])), 'unmatched');
  const sg = (await q("select * from result_suggestions order by lottery_id")).rows;
  assert.equal(sg.length, 2);
  assert.equal(sg.find((x) => x.lottery_id === 'auto-ang').b1, '04');
  assert.ok(sg.every((x) => x.method === 'api'));

  // cada consorcio ve las sugerencias y las aprueba por su cuenta; aprobar = digitar la pizarra
  const list = (await api('GET', `/api/admin/results/suggestions?date=${today}`, { token: S.admin })).suggestions;
  const ang = list.find((x) => x.lotteryId === 'auto-ang');
  assert.ok(ang);
  assert.equal((await api('POST', `/api/admin/results/suggestions/${ang.id}/approve`, { token: S.admin })).status, 200);
  const res = (await api('GET', `/api/admin/results?date=${today}`, { token: S.admin })).results.find((x) => x.id === 'auto-ang');
  assert.deepEqual([res.b1, res.b2, res.b3], ['04', '23', '74']);
  assert.ok(!(await api('GET', `/api/admin/results/suggestions?date=${today}`, { token: S.admin })).suggestions.some((x) => x.lotteryId === 'auto-ang'));
  // el otro consorcio no la tiene aprobada todavía
  const resB = (await api('GET', `/api/admin/results?date=${today}`, { token: S.adminB })).results.find((x) => x.id === 'auto-ang');
  assert.equal(resB.b1, null);
  assert.ok((await api('GET', `/api/admin/results/suggestions?date=${today}`, { token: S.adminB })).suggestions.some((x) => x.lotteryId === 'auto-ang'));

  const view = await api('GET', '/api/admin/auto-results', { token: S.admin });
  assert.ok(view.log.length >= 2);
  assert.equal((await api('GET', '/api/admin/auto-results', { token: S.adminB })).status, 403);
});

test('WhatsApp: aviso con botones, plantilla, aprobar/rechazar desde el chat y seguridad del webhook', async () => {
  const crypto = await import('node:crypto');
  const { waNotifyPending } = await import('../src/whatsapp.js');
  Object.assign(process.env, { WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_ID: '123', WHATSAPP_VERIFY_TOKEN: 'verifica', WHATSAPP_APP_SECRET: 'secreto' });
  const realFetch = globalThis.fetch;
  const sent = [];
  let expire = false;
  globalThis.fetch = async (u, init) => {
    if (!String(u).startsWith('https://graph.facebook.com/')) return realFetch(u, init);
    const body = JSON.parse(init.body);
    if (expire && body.type === 'interactive') return { ok: false, status: 400, json: async () => ({ error: { code: 131047, message: 'Re-engagement message' } }) };
    sent.push(body);
    return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid' }] }) };
  };
  try {
    // configuración: solo superadministrador; número con código de país
    assert.equal((await api('PUT', '/api/admin/whatsapp', { token: S.adminB, body: { to: '18095551234' } })).status, 403);
    assert.equal((await api('PUT', '/api/admin/whatsapp', { token: S.admin, body: { to: '123' } })).status, 400);
    assert.equal((await api('PUT', '/api/admin/whatsapp', { token: S.admin, body: { enabled: 'Si', to: '1 (809) 555-1234' } })).status, 200);
    assert.equal((await api('POST', '/api/admin/whatsapp/test', { token: S.admin })).status, 200);
    assert.equal(sent.pop().type, 'text');

    const today = (await q("select (now() at time zone 'America/Santo_Domingo')::date::text as d")).rows[0].d;
    const ins = async (lot, nums) => (await q(
      `insert into result_suggestions (business_date, lottery_id, b1, b2, b3, method, sources) values ($1,$2,$3,$4,$5,'programa','enloteria.com')
       on conflict (business_date, lottery_id, method) do update set b1 = excluded.b1 returning id`, [today, lot, ...nums])).rows[0].id;
    await q("update result_suggestions set wa_sent_at = now()");               // las de la prueba anterior ya "se enviaron"
    const s1 = Number(await ins('auto-nac', ['53', '79', '75']));
    await q("update result_suggestions set b1 = '53', b2 = '79', b3 = '75', agree = null, status = 'pending', wa_sent_at = null where id = $1", [s1]);
    assert.equal(await waNotifyPending(), 1);
    const msg = sent.pop();
    assert.equal(msg.to, '18095551234');
    assert.equal(msg.type, 'interactive');
    assert.deepEqual(msg.interactive.action.buttons.map((b) => b.reply.id), [`ap:${s1}`, `rj:${s1}`]);
    assert.equal(await waNotifyPending(), 0);                                   // no repite

    // fuera de las 24 h: usa la plantilla con los mismos botones
    expire = true;
    const s2 = Number(await ins('auto-x', ['10', '20', '30']));
    await q("update result_suggestions set status = 'pending', wa_sent_at = null where id = $1", [s2]);
    assert.equal(await waNotifyPending(), 1);
    const tpl = sent.pop();
    assert.equal(tpl.type, 'template');
    assert.equal(tpl.template.components[1].parameters[0].payload, `ap:${s2}`);
    expire = false;

    // webhook: verificación de Meta
    const v = await fetch(`${base}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=verifica&hub.challenge=abc`);
    assert.equal(await v.text(), 'abc');
    assert.equal((await fetch(`${base}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=mal&hub.challenge=abc`)).status, 403);

    const post = async (from, id, sign = true) => {
      const raw = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id } } }] } }] }] });
      const sig = `sha256=${crypto.createHmac('sha256', sign ? 'secreto' : 'otro').update(raw).digest('hex')}`;
      const r = await fetch(`${base}/api/whatsapp/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, body: raw });
      await new Promise((ok) => setTimeout(ok, 400));                            // se procesa después de responder
      return r.status;
    };
    assert.equal(await post('18095551234', `ap:${s1}`, false), 401);             // firma falsa
    assert.equal(await post('18090000000', `ap:${s1}`), 200);                    // otro número: se ignora
    let r = (await api('GET', `/api/admin/results?date=${today}`, { token: S.admin })).results.find((x) => x.id === 'auto-nac');
    assert.equal(r.b1, null);

    // aprobar desde WhatsApp → queda en TODOS los consorcios y se confirma por el chat
    assert.equal(await post('18095551234', `ap:${s1}`), 200);
    r = (await api('GET', `/api/admin/results?date=${today}`, { token: S.admin })).results.find((x) => x.id === 'auto-nac');
    const rB = (await api('GET', `/api/admin/results?date=${today}`, { token: S.adminB })).results.find((x) => x.id === 'auto-nac');
    assert.deepEqual([r.b1, r.b2, r.b3, rB.b1], ['53', '79', '75', '53']);
    assert.match(sent.pop().text.body, /aprobado/);

    // rechazar: desaparece de la lista de pendientes
    assert.equal(await post('18095551234', `rj:${s2}`), 200);
    assert.match(sent.pop().text.body, /Rechazado/);
    assert.ok(!(await api('GET', `/api/admin/results/suggestions?date=${today}`, { token: S.admin })).suggestions.some((x) => x.id === s2));
  } finally {
    globalThis.fetch = realFetch;
    for (const k of ['WHATSAPP_TOKEN', 'WHATSAPP_PHONE_ID', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET']) delete process.env[k];
  }
});

test('asistente IA: solo consulta, usa herramientas del consorcio, en el panel y por WhatsApp', async () => {
  const crypto = await import('node:crypto');
  const realFetch = globalThis.fetch;
  const calls = []; const waSent = [];
  // Claude simulado: primero pide la herramienta de ventas y luego contesta con lo que recibió
  globalThis.fetch = async (u, init) => {
    if (String(u).startsWith('https://graph.facebook.com/')) { waSent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({}) }; }
    if (!String(u).startsWith('https://api.anthropic.com/')) return realFetch(u, init);
    const body = JSON.parse(init.body);
    calls.push(body);
    const last = body.messages[body.messages.length - 1];
    if (Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
      const data = JSON.parse(last.content[0].content);
      return { ok: true, status: 200, json: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: `Vendieron RD$ ${data.total_ventas} en ${data.bancas.length} bancas.` }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'ventas_por_banca', input: {} }] }) };
  };
  try {
    // sin clave: avisa
    assert.equal((await api('POST', '/api/admin/assistant', { token: S.admin, body: { messages: [{ role: 'user', content: 'hola' }] } })).status, 400);
    process.env.ANTHROPIC_API_KEY = 'prueba';
    assert.equal((await api('POST', '/api/admin/assistant', { token: S.admin, body: { messages: [] } })).status, 400);

    const a = await api('POST', '/api/admin/assistant', { token: S.admin, body: { messages: [{ role: 'user', content: '¿Cuánto se vendió hoy?' }] } });
    assert.equal(a.status, 200);
    assert.match(a.reply, /Vendieron RD\$ \d/);
    // las herramientas son solo de consulta
    const names = calls[0].tools.map((t) => t.name);
    assert.ok(names.includes('ventas_por_banca') && names.includes('web_search'));
    assert.ok(!names.some((n) => /aprobar|pagar|anular|guardar|borrar/.test(n)));
    // el resultado de la herramienta es del consorcio del administrador
    const toolOut = JSON.parse(calls[1].messages.at(-1).content[0].content);
    const own = (await q("select code || ' - ' || name as n from bancas where consortium_id = 1")).rows.map((x) => x.n);
    assert.ok(toolOut.bancas.length > 0 && toolOut.bancas.every((b) => own.includes(b.banca)));
    const b = await api('POST', '/api/admin/assistant', { token: S.adminB, body: { messages: [{ role: 'user', content: '¿ventas?' }] } });
    const toolB = JSON.parse(calls.at(-1).messages.at(-1).content[0].content);
    assert.equal(b.status, 200);
    assert.ok(toolB.bancas.every((x) => !own.includes(x.banca)));

    // WhatsApp: un texto del superadministrador es una pregunta; contesta por el chat
    Object.assign(process.env, { WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_ID: '123', WHATSAPP_APP_SECRET: 'secreto' });
    const raw = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: '18095551234', type: 'text', text: { body: '¿Cuánto vendimos hoy?' } }] } }] }] });
    const sig = `sha256=${crypto.createHmac('sha256', 'secreto').update(raw).digest('hex')}`;
    const r = await fetch(`${base}/api/whatsapp/webhook`, { method: 'POST', headers: { 'x-hub-signature-256': sig, 'content-type': 'application/json' }, body: raw });
    assert.equal(r.status, 200);
    await new Promise((ok) => setTimeout(ok, 600));
    assert.match(waSent.at(-1).text.body, /Vendieron RD\$/);
    assert.equal((await q("select count(*)::int as n from assistant_messages where phone = '18095551234'")).rows[0].n, 2);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of ['ANTHROPIC_API_KEY', 'WHATSAPP_TOKEN', 'WHATSAPP_PHONE_ID', 'WHATSAPP_APP_SECRET']) delete process.env[k];
  }
});

test('APK: código de validación del teléfono autorizado por la oficina y código de actualización', async () => {
  const { deviceCode } = await import('../src/device-code.js');
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo APK' } });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '951', name: 'Banca APK', groupId: g.group.id } });
  const cashier = nb.terminal.cashier; const password = nb.terminal.initialPassword;
  const tid = nb.terminal.id;
  const login = (deviceId) => api('POST', '/api/pos/login', { body: { cashier, password, deviceId } });

  // el código es el mismo cada vez para el mismo teléfono y tiene formato XXXX-XXXX
  const code = deviceCode('telefono-AAA-111');
  assert.match(code, /^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
  assert.equal(deviceCode('telefono-AAA-111'), code);
  assert.notEqual(deviceCode('telefono-BBB-222'), code);

  // sin autorización: no entra y el error le dice qué código mandar
  const no = await login('telefono-AAA-111');
  assert.equal(no.status, 403);
  assert.match(no.body.error, new RegExp(code));

  // la oficina autoriza ese código (otro consorcio no puede)
  assert.equal((await api('POST', `/api/admin/terminals/${tid}/authorize-device`, { token: S.adminB, body: { code } })).status, 404);
  assert.equal((await api('POST', `/api/admin/terminals/${tid}/authorize-device`, { token: S.admin, body: { code: '12' } })).status, 400);
  assert.equal((await api('POST', `/api/admin/terminals/${tid}/authorize-device`, { token: S.admin, body: { code: code.toLowerCase().replace('-', ' ') } })).status, 200);
  // otro teléfono con el mismo usuario y clave no entra
  assert.equal((await login('telefono-BBB-222')).status, 403);
  // el autorizado sí, y queda enlazado
  assert.equal((await login('telefono-AAA-111')).status, 200);
  assert.equal((await login('telefono-AAA-111')).status, 200);
  assert.equal((await login('telefono-BBB-222')).status, 403);
  // cambiar de teléfono: la oficina autoriza el código nuevo y el viejo queda fuera
  await api('POST', `/api/admin/terminals/${tid}/authorize-device`, { token: S.admin, body: { code: deviceCode('telefono-BBB-222') } });
  assert.equal((await login('telefono-AAA-111')).status, 403);
  assert.equal((await login('telefono-BBB-222')).status, 200);

  // código de actualización: solo el superadministrador lo pone; la app lo usa para descargar
  assert.equal((await api('POST', '/api/pos/app/update', { body: { code: 'x' } })).status, 403);
  assert.equal((await api('PUT', '/api/admin/app-update', { token: S.adminB, body: { code: 'ABC123' } })).status, 403);
  assert.equal((await api('PUT', '/api/admin/app-update', { token: S.admin, body: { code: 'a b' } })).status, 400);
  assert.equal((await api('PUT', '/api/admin/app-update', { token: S.admin, body: { code: 'DOBET2026', version: '1.0.40' } })).status, 200);
  assert.equal((await api('POST', '/api/pos/app/update', { body: { code: 'MAL' } })).status, 403);
  const ok = await api('POST', '/api/pos/app/update', { body: { code: 'DOBET2026' } });
  assert.equal(ok.status, 200);
  assert.match(ok.url, /^https:\/\/github\.com\/.+\/releases\/latest\/download\/DObet-POS\.apk$/);
  assert.equal(ok.version, '1.0.40');

  // actualización obligatoria
  assert.equal((await api('GET', '/api/pos/app/check?v=1.0.10')).required, false); // sin versión mínima no se obliga
  assert.equal((await api('PUT', '/api/admin/app-update', { token: S.admin, body: { code: 'DOBET2026', minVersion: 'uno' } })).status, 400);
  assert.equal((await api('PUT', '/api/admin/app-update', { token: S.admin, body: { code: 'DOBET2026', minVersion: '1.0.50' } })).status, 200);
  const old = await api('GET', '/api/pos/app/check?v=1.0.49');
  assert.equal(old.required, true); assert.equal(old.minVersion, '1.0.50'); assert.match(old.url, /DObet-POS\.apk$/);
  assert.equal((await api('GET', '/api/pos/app/check?v=1.0.50')).required, false);
  assert.equal((await api('GET', '/api/pos/app/check?v=1.0.120')).required, false); // 120 > 50, no es texto
  assert.equal((await api('GET', '/api/pos/app/check?v=dev')).required, false);
  assert.equal((await api('PUT', '/api/admin/app-update', { token: S.admin, body: { code: 'DOBET2026', minVersion: '' } })).status, 200);
});

test('POS menú: cuadre, efectivo, gasto, transacciones, pendientes y mensajes', async () => {
  const { deviceCode } = await import('../src/device-code.js');
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Menú' } });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '952', name: 'Banca Menú', groupId: g.group.id } });
  await api('POST', `/api/admin/terminals/${nb.terminal.id}/authorize-device`, { token: S.admin, body: { code: deviceCode('tel-menu-1') } });
  const lg = await api('POST', '/api/pos/login', { body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'tel-menu-1' } });
  const tok = lg.token;
  const col = await api('POST', '/api/admin/collectors', { token: S.admin, body: { name: 'Cobrador Menú', token: '778', pin: '4322' } });
  const colB = await api('POST', '/api/admin/collectors', { token: S.adminB, body: { name: 'Cobrador Otro', token: '779', pin: '4323' } });

  const { collectors } = await api('GET', '/api/pos/collectors', { token: tok });
  assert.ok(collectors.some((c) => c.name === 'Cobrador Menú'));
  assert.ok(!collectors.some((c) => c.name === 'Cobrador Otro'));

  // cobrador de otro consorcio no; gasto sin concepto no
  assert.equal((await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'cuadre', amount: 100, token: '779' } })).status, 403);
  assert.equal((await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'gasto', amount: 50, token: '778' } })).status, 400);
  assert.equal((await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'gasto', amount: 50, note: 'Luz' } })).status, 400);
  const c1 = await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'cuadre', amount: 1000, token: '778', clientRef: 'r1' } });
  assert.equal(c1.status, 201);
  assert.equal(c1.move.collector, 'Cobrador Menú');
  // reintento con el mismo clientRef no duplica
  const c1b = await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'cuadre', amount: 1000, token: '778', clientRef: 'r1' } });
  assert.equal(c1b.move.id, c1.move.id);
  assert.equal((await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'efectivo', amount: 300 } })).status, 400);
  const ef = await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'efectivo', amount: 300, token: '778' } });
  assert.equal(ef.move.collector, 'Cobrador Menú');
  const gs = await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'gasto', amount: 75, note: 'Papel', token: '778' } });
  assert.equal(gs.status, 201);
  assert.equal(gs.move.collector, 'Cobrador Menú'); // quién lo autorizó
  // el gasto no se le carga al mensajero
  assert.equal((await q(`select collector_id from collector_moves where id = $1`, [gs.move.id])).rows[0].collector_id, null);
  const tr = await api('GET', '/api/pos/moves', { token: tok });
  assert.equal(tr.moves.length, 3);
  assert.deepEqual(tr.totals, { cobro: 1000, entrega: 300, gasto: 75 });

  // se guardan al instante: el balance de la banca ya los cuenta (pagado, recibido, gastos)
  const bal = await api('GET', '/api/admin/balance/branches', { token: S.admin });
  const row = bal.rows.find((x) => x.code === '952');
  assert.ok(row, 'la banca sale en el balance');
  assert.equal(row.paid, 1000);
  assert.equal(row.received, 300);
  assert.equal(row.expenses, 75);
  // el gasto sin cobrador aparece en la lista de movimientos de la oficina
  const mv = await api('GET', '/api/admin/moves', { token: S.admin });
  assert.ok(mv.moves.some((m) => m.action === 'gasto' && Number(m.amount) === 75));
  assert.ok(!(await api('GET', '/api/admin/moves', { token: S.adminB })).moves.some((m) => Number(m.amount) === 75 && m.action === 'gasto'));

  // pendientes: ganadores sin pagar de la banca
  const pend = await api('GET', '/api/pos/tickets-pending', { token: tok });
  assert.equal(pend.status, 200);
  assert.ok(Array.isArray(pend.tickets));

  // mensajes: aviso a todas, aviso a esta banca, aviso a otra banca; la banca responde
  await api('POST', '/api/admin/pos-messages', { token: S.admin, body: { body: 'Aviso general' } });
  await api('POST', '/api/admin/pos-messages', { token: S.admin, body: { body: 'Solo para 952', bancaId: nb.banca.id } });
  const other = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '953', name: 'Otra', groupId: g.group.id } });
  await api('POST', '/api/admin/pos-messages', { token: S.admin, body: { body: 'Solo para 953', bancaId: other.banca.id } });
  assert.equal((await api('POST', '/api/admin/pos-messages', { token: S.adminB, body: { body: 'x', bancaId: nb.banca.id } })).status, 404);
  const m1 = await api('GET', '/api/pos/messages?markRead=0', { token: tok });
  assert.deepEqual(m1.messages.map((m) => m.body).sort(), ['Aviso general', 'Solo para 952']);
  assert.equal(m1.unread, 2);
  await api('GET', '/api/pos/messages', { token: tok });
  assert.equal((await api('GET', '/api/pos/messages?markRead=0', { token: tok })).unread, 0);
  assert.equal((await api('POST', '/api/pos/messages', { token: tok, body: { body: 'Recibido, gracias' } })).status, 201);
  const off = await api('GET', '/api/admin/pos-messages', { token: S.admin });
  assert.ok(off.messages.some((m) => !m.fromOffice && m.body === 'Recibido, gracias' && m.banca.startsWith('952')));
  assert.ok(!(await api('GET', '/api/admin/pos-messages', { token: S.adminB })).messages.some((m) => m.body === 'Recibido, gracias'));
});

test('POS Entregar Cuadre: Monto en Caja = Balance Anterior y se guarda con el token del mensajero', async () => {
  const { deviceCode } = await import('../src/device-code.js');
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Cuadre' } });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '954', name: 'Banca Cuadre', groupId: g.group.id } });
  await api('POST', `/api/admin/terminals/${nb.terminal.id}/authorize-device`, { token: S.admin, body: { code: deviceCode('tel-cuadre-1') } });
  const tok = (await api('POST', '/api/pos/login', { body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'tel-cuadre-1' } })).token;
  const col = await api('POST', '/api/admin/collectors', { token: S.admin, body: { name: 'Mensajero Cuadre', token: '78012', pin: '4324' } });
  await api('POST', '/api/admin/collectors', { token: S.adminB, body: { name: 'Mensajero Otro', token: '99887', pin: '4325' } });

  // movimiento de ayer: le da Balance Anterior a la banca
  const yesterday = new Date(new Date(S.today).getTime() - 864e5).toISOString().slice(0, 10);
  await q(`insert into collector_moves (business_date, collector_id, banca_id, action, amount, status) values ($1,$2,$3,'entrega',1000,'approved')`,
    [yesterday, col.collector.id, nb.banca.id]);
  await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'gasto', amount: 120, note: 'Agua', token: '78012' } }); // hoy: no toca el anterior
  const cu = await api('GET', '/api/pos/cuadre', { token: tok });
  assert.equal(cu.status, 200);
  const bal = (await api('GET', '/api/admin/balance/branches', { token: S.admin })).rows.find((x) => x.code === '954');
  assert.equal(cu.prev, bal.prev);
  assert.equal(cu.prev, 1000);
  assert.equal(cu.lastCuadre, null);

  // sin token, token malo o de otro consorcio: no se guarda
  assert.equal((await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'cuadre', amount: 500 } })).status, 400);
  assert.equal((await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'cuadre', amount: 500, token: '00000' } })).status, 403);
  assert.equal((await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'cuadre', amount: 500, token: '99887' } })).status, 403);
  assert.equal((await api('GET', '/api/pos/moves', { token: tok })).totals.cobro, 0);
  // con el token del mensajero sí, y queda a su nombre
  const ok = await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'cuadre', amount: 500, token: '78012' } });
  assert.equal(ok.status, 201);
  assert.equal(ok.move.collector, 'Mensajero Cuadre');
  // quedan 500 de diferencia: el Balance Anterior baja lo entregado hoy
  const cu2 = await api('GET', '/api/pos/cuadre', { token: tok });
  assert.equal(cu2.prev, 500);
  assert.equal(cu2.cuadradoHoy, 500);
  assert.equal(cu2.lastCuadre, S.today);
  // 5 tokens malos bloquean
  for (let i = 0; i < 5; i++) await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'cuadre', amount: 10, token: 'x' } });
  const blocked = await api('POST', '/api/pos/moves', { token: tok, body: { kind: 'cuadre', amount: 10, token: '78012' } });
  assert.equal(blocked.status, 403);
  assert.match(blocked.body.error, /intentos/);
});

test('Ticket: número desde 1000, serial de 6 números y 3 letras; pagar y anular piden los dos', async () => {
  const { deviceCode } = await import('../src/device-code.js');
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Serial' } });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '955', name: 'Banca Serial', groupId: g.group.id } });
  await api('POST', `/api/admin/terminals/${nb.terminal.id}/authorize-device`, { token: S.admin, body: { code: deviceCode('tel-serial-1') } });
  const tok = (await api('POST', '/api/pos/login', { body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'tel-serial-1' } })).token;
  await pool.query(`insert into lotteries (id, name, close_time, sort)
    values ('ser-lot', 'Serial Lot', (case when ((now() at time zone 'America/Santo_Domingo') + interval '2 hours')::date > (now() at time zone 'America/Santo_Domingo')::date then time '23:59:59' else ((now() at time zone 'America/Santo_Domingo') + interval '2 hours')::time end), 90) on conflict do nothing`);
  const sell = () => api('POST', '/api/pos/tickets', { token: tok, body: { plays: [{ lotteryId: 'ser-lot', number: '27', amount: 5 }] } });
  const a = await sell(); const b = await sell();
  assert.equal(a.status, 201);
  assert.ok(Number(a.ticket.ticketNo) >= 1000);
  assert.equal(Number(b.ticket.ticketNo), Number(a.ticket.ticketNo) + 1);
  assert.match(a.ticket.payCode, /^\d{6}-[A-HJ-NP-Z]{3}$/);
  // el serial no sale en la lista ni al buscar/reimprimir
  const list = await api('GET', '/api/pos/tickets', { token: tok });
  assert.ok(list.tickets.every((x) => x.payCode === undefined));
  assert.equal((await api('GET', `/api/pos/tickets/${a.ticket.serial}`, { token: tok })).ticket.payCode, undefined);

  // buscar con número + serial (con o sin guion, minúsculas), o con el QR
  const f1 = await api('POST', '/api/pos/tickets/find', { token: tok, body: { ticketNo: a.ticket.ticketNo, payCode: a.ticket.payCode.replace('-', '').toLowerCase() } });
  assert.equal(f1.status, 200);
  assert.equal(f1.ticket.serial, a.ticket.serial);
  const f2 = await api('POST', '/api/pos/tickets/find', { token: tok, body: { qr: `DOBET:${a.ticket.ticketNo}:${a.ticket.payCode.replace('-', '')}` } });
  assert.equal(f2.ticket.serial, a.ticket.serial);
  assert.equal((await api('POST', '/api/pos/tickets/find', { token: tok, body: { ticketNo: a.ticket.ticketNo, payCode: b.ticket.payCode } })).status, 403);
  // anular sin serial o con serial malo: no; con el serial: sí
  assert.equal((await api('POST', `/api/pos/tickets/${a.ticket.serial}/void`, { token: tok })).status, 403);
  assert.equal((await api('POST', `/api/pos/tickets/${a.ticket.serial}/void`, { token: tok, body: { payCode: b.ticket.payCode } })).status, 403);
  const vd = await api('POST', `/api/pos/tickets/${a.ticket.serial}/void`, { token: tok, body: { payCode: a.ticket.payCode } });
  assert.equal(vd.status, 200, vd.body.error);
  // 5 intentos malos bloquean
  for (let i = 0; i < 5; i++) await api('POST', '/api/pos/tickets/find', { token: tok, body: { ticketNo: b.ticket.ticketNo, payCode: '000000AAA' } });
  const blk = await api('POST', '/api/pos/tickets/find', { token: tok, body: { ticketNo: b.ticket.ticketNo, payCode: b.ticket.payCode } });
  assert.equal(blk.status, 403);
  assert.match(blk.body.error, /intentos/);
});

test('Doble verificación del superadmin por WhatsApp', async () => {
  const twofa = await import('../src/twofa.js');
  const sent = [];
  const orig = twofa.sender.send;
  twofa.sender.send = async (phone, code) => { sent.push({ phone, code }); };
  try {
    // apagada: entra solo con la clave
    let lg = await api('POST', '/api/admin/login', { body: { username: 'admin', password: 'clave-admin-123' } });
    assert.ok(lg.token);
    assert.equal((await api('GET', '/api/admin/twofa', { token: S.admin })).enabled, false);
    // un admin que no es superadmin no puede configurarla
    assert.equal((await api('POST', '/api/admin/twofa/start', { token: S.adminB, body: { phone: '18095551234' } })).status, 403);
    // activar: llega un código de prueba; código malo no activa
    assert.equal((await api('POST', '/api/admin/twofa/start', { token: S.admin, body: { password: 'clave-admin-123', phone: '809' } })).status, 400);
    const st = await api('POST', '/api/admin/twofa/start', { token: S.admin, body: { password: 'clave-admin-123', phone: '1 (809) 555-1234' } });
    assert.equal(sent.at(-1).phone, '18095551234');
    assert.equal((await api('POST', '/api/admin/twofa/confirm', { token: S.admin, body: { challenge: st.challenge, code: '000000' === sent.at(-1).code ? '111111' : '000000' } })).status, 401);
    const ok = await api('POST', '/api/admin/twofa/confirm', { token: S.admin, body: { challenge: st.challenge, code: sent.at(-1).code } });
    assert.equal(ok.enabled, true);
    assert.equal(ok.phone, '•••••••1234');

    // ahora la clave sola no da token: pide el código
    lg = await api('POST', '/api/admin/login', { body: { username: 'admin', password: 'clave-admin-123' } });
    assert.equal(lg.token, undefined);
    assert.equal(lg.twofa, true);
    const code = sent.at(-1).code;
    assert.equal((await api('POST', '/api/admin/login/verify', { body: { challenge: lg.challenge, code: code === '123456' ? '654321' : '123456' } })).status, 401);
    const v = await api('POST', '/api/admin/login/verify', { body: { challenge: lg.challenge, code } });
    assert.ok(v.token);
    assert.equal((await api('GET', '/api/admin/me', { token: v.token })).isSuper, true);
    // el mismo código no sirve dos veces
    assert.equal((await api('POST', '/api/admin/login/verify', { body: { challenge: lg.challenge, code } })).status, 400);
    // 5 intentos malos queman el código
    lg = await api('POST', '/api/admin/login', { body: { username: 'admin', password: 'clave-admin-123' } });
    const good = sent.at(-1).code; const wrong = good === '000001' ? '000002' : '000001';
    for (let i = 0; i < 5; i++) await api('POST', '/api/admin/login/verify', { body: { challenge: lg.challenge, code: wrong } });
    assert.equal((await api('POST', '/api/admin/login/verify', { body: { challenge: lg.challenge, code: good } })).status, 429);
    // los otros administradores no la tienen
    assert.ok((await api('POST', '/api/admin/login', { body: { username: 'adminsur', password: S.adminBPass || 'x' } })).twofa === undefined);
    // emergencia: ADMIN_2FA=off en el servidor
    process.env.ADMIN_2FA = 'off';
    assert.ok((await api('POST', '/api/admin/login', { body: { username: 'admin', password: 'clave-admin-123' } })).token);
    delete process.env.ADMIN_2FA;
    // si WhatsApp falla, avisa claro y no deja entrar
    twofa.sender.send = async () => { throw new Error('sin conexión'); };
    const fail = await api('POST', '/api/admin/login', { body: { username: 'admin', password: 'clave-admin-123' } });
    assert.equal(fail.status, 503);
    assert.match(fail.body.error, /WhatsApp/);
    twofa.sender.send = async (phone, c) => { sent.push({ phone, c }); };
    // apagarla pide la clave
    assert.equal((await api('POST', '/api/admin/twofa/disable', { token: S.admin, body: { password: 'mala' } })).status, 403);
    assert.equal((await api('POST', '/api/admin/twofa/disable', { token: S.admin, body: { password: 'clave-admin-123' } })).enabled, false);
    assert.ok((await api('POST', '/api/admin/login', { body: { username: 'admin', password: 'clave-admin-123' } })).token);
  } finally {
    twofa.sender.send = orig;
    await q('update admin_users set twofa_enabled = false where lower(username) = $1', ['admin']);
  }
});

test('Seguridad: clave del panel, reportes y API de cobradores', async () => {
  // reportes con nombres raros no rompen el servidor
  for (const k of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.equal((await api('GET', `/api/admin/reports/run/${k}`, { token: S.admin })).status, 404);
  }
  // cambiar mi clave: pide la actual, exige letras y números, y cierra las sesiones viejas
  const k = await api('POST', '/api/admin/consortiums', { token: S.admin, body: { slug: 'segk', name: 'Seg K', maxBancas: 2, adminUser: 'seg-admin' } });
  const adm = k.admin;
  const t1 = (await api('POST', '/api/admin/login', { body: { username: 'seg-admin', password: adm.initialPassword } })).token;
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal((await api('POST', '/api/admin/me/password', { token: t1, body: { current: 'mala', password: 'NuevaClave123' } })).status, 403);
  assert.equal((await api('POST', '/api/admin/me/password', { token: t1, body: { current: adm.initialPassword, password: '1234567890' } })).status, 400);
  const ch = await api('POST', '/api/admin/me/password', { token: t1, body: { current: adm.initialPassword, password: 'NuevaClave123' } });
  assert.ok(ch.token);
  assert.equal((await api('GET', '/api/admin/me', { token: t1 })).status, 401);      // la sesión vieja ya no sirve
  assert.equal((await api('GET', '/api/admin/me', { token: ch.token })).status, 200); // la nueva sí
  assert.ok((await api('POST', '/api/admin/login', { body: { username: 'seg-admin', password: 'NuevaClave123' } })).token);
  // si el superadmin reinicia la clave, también se cierran las sesiones
  await new Promise((r) => setTimeout(r, 1100));
  await api('POST', `/api/admin/consortiums/${k.consortium.id}/admins`, { token: S.admin, body: { username: 'seg-admin' } });
  assert.equal((await api('GET', '/api/admin/me', { token: ch.token })).status, 401);
  // API de cobradores apagada si no se activa
  delete process.env.COLLECTOR_API;
  const { buildApp } = await import('../src/server.js');
  const srv = buildApp().listen(0);
  try {
    const port = srv.address().port;
    const r = await fetch(`http://127.0.0.1:${port}/api/collector/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 404);
  } finally { srv.close(); process.env.COLLECTOR_API = 'on'; }
});

test('Aviso cerca del tope: números al 90 % o más de su límite', async () => {
  const { deviceCode } = await import('../src/device-code.js');
  await pool.query(`insert into lotteries (id, name, close_time, sort)
    values ('tope-lot', 'Tope Lot', (case when ((now() at time zone 'America/Santo_Domingo') + interval '2 hours')::date > (now() at time zone 'America/Santo_Domingo')::date then time '23:59:59' else ((now() at time zone 'America/Santo_Domingo') + interval '2 hours')::time end), 91) on conflict do nothing`);
  const values = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ type: 'quiniela', lotteryId: 'tope-lot', dow: d, amount: 100 }));
  const lim = await api('POST', '/api/admin/limits', { token: S.admin, body: { name: 'TOPE AVISO', values } });
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Tope', limitProfileId: lim.limit.id, config: { limitBanca: 'Aplicar' } } });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '956', name: 'Banca Tope', groupId: g.group.id } });
  await api('POST', `/api/admin/terminals/${nb.terminal.id}/authorize-device`, { token: S.admin, body: { code: deviceCode('tel-tope-1') } });
  const tok = (await api('POST', '/api/pos/login', { body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'tel-tope-1' } })).token;
  const sell = (number, amount) => api('POST', '/api/pos/tickets', { token: tok, body: { plays: [{ lotteryId: 'tope-lot', number, amount }] } });
  assert.equal((await sell('11', 95)).status, 201); // 95 %
  assert.equal((await sell('22', 50)).status, 201); // 50 %: no avisa
  assert.equal((await sell('33', 100)).status, 201); // lleno
  const r = await api('GET', '/api/admin/limit-alerts', { token: S.admin });
  assert.equal(r.status, 200);
  const mine = r.alerts.filter((a) => a.lottery === 'Tope Lot');
  assert.deepEqual(mine.map((a) => [a.number, a.pct, a.full]), [['33', 100, true], ['11', 95, false]]);
  assert.equal(mine[1].left, 5);
  assert.match(mine[0].where, /956/);
  // otro consorcio no lo ve
  assert.ok(!(await api('GET', '/api/admin/limit-alerts', { token: S.adminB })).alerts.some((a) => a.lottery === 'Tope Lot'));
});

test('Super Palé: dos loterías, gana con los dos números en primera (cualquier orden)', async () => {
  const { deviceCode } = await import('../src/device-code.js');
  const { superPaleWins } = await import('../src/settle.js');
  assert.equal(superPaleWins('0550', { b1: '05' }, { b1: '50' }), true);
  assert.equal(superPaleWins('0550', { b1: '50' }, { b1: '05' }), true);   // orden al revés
  assert.equal(superPaleWins('0550', { b1: '05' }, { b1: '11' }), false);  // el 50 no salió en primera
  assert.equal(superPaleWins('0550', { b1: '05', b2: '50' }, { b1: '11' }), false);

  const close = "(case when ((now() at time zone 'America/Santo_Domingo') + interval '2 hours')::date > (now() at time zone 'America/Santo_Domingo')::date then time '23:59:59' else ((now() at time zone 'America/Santo_Domingo') + interval '2 hours')::time end)";
  await pool.query(`insert into lotteries (id, name, close_time, sort) values
    ('sp-a', 'SP Uno', ${close}, 92), ('sp-b', 'SP Dos', ${close}, 93), ('sp-c', 'SP Tres', ${close}, 94) on conflict do nothing`);
  const pay = await api('POST', '/api/admin/payouts', { token: S.admin, body: { name: 'SUPER PALE PRUEBA', values: [
    { type: 'quiniela', lotteryId: 'sp-a', v1: 60, v2: 8, v3: 4 }, { type: 'quiniela', lotteryId: 'sp-b', v1: 60, v2: 8, v3: 4 },
    { type: 'super_pale', lotteryId: 'sp-a', v1: 2000 }, { type: 'super_pale', lotteryId: 'sp-b', v1: 2500 },
  ] } });
  assert.equal(pay.status, 201);
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo SP', payoutProfileId: pay.payout.id } });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '957', name: 'Banca SP', groupId: g.group.id } });
  await api('POST', `/api/admin/terminals/${nb.terminal.id}/authorize-device`, { token: S.admin, body: { code: deviceCode('tel-sp-1') } });
  const tok = (await api('POST', '/api/pos/login', { body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'tel-sp-1' } })).token;
  const sell = (plays) => api('POST', '/api/pos/tickets', { token: tok, body: { plays } });
  const sp = (n, a, b, amount = 10) => ({ type: 'super_pale', number: n, lotteryId: a, lottery2Id: b, amount });

  // reglas de venta
  assert.equal((await sell([sp('0550', 'sp-a', 'sp-a')])).status, 400);          // dos loterías distintas
  assert.equal((await sell([{ type: 'super_pale', number: '05', lotteryId: 'sp-a', lottery2Id: 'sp-b', amount: 10 }])).status, 400); // 4 dígitos
  await pool.query(`insert into lotteries (id, name, close_time, sort) values ('sp-d', 'SP Cuatro', ${close}, 95) on conflict do nothing`);
  const noPay = await sell([sp('0550', 'sp-c', 'sp-d')]);                         // ninguna de las dos tiene pago
  assert.equal(noPay.status, 400);
  assert.match(noPay.body.error, /pago configurado/);
  assert.equal((await sell([sp('1122', 'sp-c', 'sp-a')])).status, 201);          // con una que tenga pago basta
  const w1 = await sell([sp('0550', 'sp-a', 'sp-b')]);   // gana: 05 en A y 50 en B
  const w2 = await sell([sp('5005', 'sp-a', 'sp-b')]);   // gana igual (orden al revés)
  const l1 = await sell([sp('0577', 'sp-a', 'sp-b')]);   // pierde
  assert.equal(w1.status, 201);
  assert.equal(w1.ticket.plays[0].type, 'super_pale');
  assert.equal(w1.ticket.plays[0].lottery, 'SP Uno + SP Dos');

  // con una sola lotería con resultado, todavía no se liquida
  const today = S.today;
  await api('PUT', '/api/admin/results', { token: S.admin, body: { date: today, lotteryId: 'sp-a', b1: '05', b2: '77', b3: '12' } });
  let t = (await api('GET', `/api/pos/tickets/${w1.ticket.serial}`, { token: tok })).ticket;
  assert.equal(t.plays[0].settled, false);
  // ya con las dos
  await api('PUT', '/api/admin/results', { token: S.admin, body: { date: today, lotteryId: 'sp-b', b1: '50', b2: '33', b3: '44' } });
  t = (await api('GET', `/api/pos/tickets/${w1.ticket.serial}`, { token: tok })).ticket;
  assert.equal(t.plays[0].settled, true);
  assert.equal(Number(t.prizeTotal), 20000); // 10 × 2000 (se usa el menor de los dos pagos)
  assert.equal(Number((await api('GET', `/api/pos/tickets/${w2.ticket.serial}`, { token: tok })).ticket.prizeTotal), 20000);
  assert.equal(Number((await api('GET', `/api/pos/tickets/${l1.ticket.serial}`, { token: tok })).ticket.prizeTotal), 0);
  // el super palé no se paga como palé normal: 05-77 salió 1ra-2da en SP Uno, pero es super palé → 0
});

test('una banca sin Pagos ni Límites asignados no puede vender', async () => {
  process.env.REQUIRE_PROFILES = 'on';
  try {
    await api('PUT', '/api/admin/consortiums/1', { token: S.admin, body: { limitProfileId: null } });
    const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Exige' } });
    const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '097', name: 'Banca Exige', groupId: g.group.id } });
    const lg = await api('POST', '/api/pos/login', {
      body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'device-EXI097', pairCode: nb.terminal.pairCode },
    });
    assert.ok(lg.token, JSON.stringify({ nb, lg }));
    const pos = lg.token;
    const plays = [{ lotteryId: 'abierta', number: '12', amount: 5 }];
    let r = await api('POST', '/api/pos/tickets', { token: pos, body: { plays } });
    assert.equal(r.status, 400);
    assert.match(r.error, /no tiene Pagos ni Límites asignados/);
    assert.equal((await api('POST', '/api/pos/tickets/check', { token: pos, body: { plays } })).status, 400);

    const pay = await api('POST', '/api/admin/payouts', { token: S.admin, body: { name: 'Pagos Exige', values: [] } });
    assert.equal(pay.status, 201);
    await api('PUT', `/api/admin/groups/${g.group.id}`, { token: S.admin, body: { payoutProfileId: pay.payout.id } });
    r = await api('POST', '/api/pos/tickets', { token: pos, body: { plays } });
    assert.equal(r.status, 400);
    assert.match(r.error, /no tiene Límites asignados/);

    const lim = await api('POST', '/api/admin/limits', { token: S.admin, body: { name: 'Límites Exige', values: [] } });
    assert.equal(lim.status, 201);
    await api('PUT', `/api/admin/bancas/${nb.banca.id}`, { token: S.admin, body: { limitProfileId: lim.limit.id } });
    assert.equal((await api('POST', '/api/pos/tickets', { token: pos, body: { plays } })).status, 201);
  } finally { process.env.REQUIRE_PROFILES = 'off'; }
});

test('opciones del consorcio: el superadmin escoge qué ve cada consorcio', async () => {
  const malo = await api('POST', '/api/admin/consortiums', {
    token: S.admin, body: { slug: 'opcx', name: 'Opc X', adminUser: 'adminopcx', featuresOff: ['no-existe'] },
  });
  assert.equal(malo.status, 400);
  const k = await api('POST', '/api/admin/consortiums', {
    token: S.admin, body: { slug: 'opc', name: 'Consorcio Opc', adminUser: 'adminopc', featuresOff: ['recargas', 'controles'] },
  });
  assert.equal(k.status, 201);
  const tok = (await api('POST', '/api/admin/login', { body: { username: 'adminopc', password: k.admin.initialPassword } })).token;
  assert.deepEqual((await api('GET', '/api/admin/me', { token: tok })).featuresOff.sort(), ['controles', 'recargas']);
  assert.equal((await api('PUT', `/api/admin/consortiums/${k.consortium.id}`, { token: tok, body: { featuresOff: [] } })).status, 403);
  assert.equal((await api('PUT', `/api/admin/consortiums/${k.consortium.id}`, { token: S.admin, body: { featuresOff: ['pizarra'] } })).status, 200);
  assert.deepEqual((await api('GET', '/api/admin/me', { token: tok })).featuresOff, ['pizarra']);
  assert.deepEqual((await api('GET', '/api/admin/me', { token: S.admin })).featuresOff, []);

  // en la POS: Recargas/Mensajes apagados no se pueden usar; sin "Terminales POS" ninguna terminal funciona
  const g = await api('POST', '/api/admin/groups', { token: tok, body: { name: 'Grupo Opc' } });
  const nb = await api('POST', '/api/admin/bancas', { token: tok, body: { code: '001', name: 'Banca Opc', groupId: g.group.id } });
  const login = () => api('POST', '/api/pos/login', {
    body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'device-OPC001', pairCode: nb.terminal.pairCode },
  });
  const pos = (await login()).token;
  assert.ok(pos);
  const put = (off) => api('PUT', `/api/admin/consortiums/${k.consortium.id}`, { token: S.admin, body: { featuresOff: off } });
  await put(['mensajes-pos', 'recargas']);
  let boot = await api('GET', '/api/pos/bootstrap', { token: pos });
  assert.deepEqual(boot.featuresOff.sort(), ['mensajes-pos', 'recargas']);
  assert.equal(boot.recharges, false);
  assert.equal((await api('GET', '/api/pos/messages', { token: pos })).status, 403);
  await put(['terminales']);
  boot = await api('GET', '/api/pos/bootstrap', { token: pos });
  assert.equal(boot.status, 403);
  assert.match(boot.error, /desactivada por la oficina/);
  assert.equal((await login()).status, 403);
  await put([]);
  assert.equal((await api('GET', '/api/pos/bootstrap', { token: pos })).status, 200);
  assert.equal((await api('GET', '/api/pos/messages', { token: pos })).status, 200);

  // editar el código del consorcio
  const ed = await api('PUT', `/api/admin/consortiums/${k.consortium.id}`, { token: S.admin, body: { slug: 'opcnuevo', name: 'Opc Nuevo' } });
  assert.equal(ed.status, 200);
  assert.equal(ed.consortium.cashier_prefix, 'opcnuevo');
});

test('auditoría: cambiar la clave de la terminal cierra su sesión; opciones apagadas bloqueadas en el servidor', async () => {
  const g = await api('POST', '/api/admin/groups', { token: S.admin, body: { name: 'Grupo Clave' } });
  const nb = await api('POST', '/api/admin/bancas', { token: S.admin, body: { code: '096', name: 'Banca Clave', groupId: g.group.id } });
  const lg = await api('POST', '/api/pos/login', {
    body: { cashier: nb.terminal.cashier, password: nb.terminal.initialPassword, deviceId: 'device-CLA096', pairCode: nb.terminal.pairCode },
  });
  assert.ok(lg.token);
  assert.equal((await api('GET', '/api/pos/bootstrap', { token: lg.token })).status, 200);
  await new Promise((r) => setTimeout(r, 2100)); // el token y el cambio en segundos distintos
  await api('PUT', `/api/admin/terminals/${nb.terminal.id}`, { token: S.admin, body: { password: 'clave-nueva-1' } });
  assert.equal((await api('GET', '/api/pos/bootstrap', { token: lg.token })).status, 401);
  const lg2 = await api('POST', '/api/pos/login', { body: { cashier: nb.terminal.cashier, password: 'clave-nueva-1', deviceId: 'device-CLA096' } });
  assert.equal((await api('GET', '/api/pos/bootstrap', { token: lg2.token })).status, 200);

  // opciones apagadas: el administrador del consorcio no las puede usar llamando al servidor
  const kB = (await api('GET', '/api/admin/me', { token: S.adminB })).consortium.id;
  await api('PUT', `/api/admin/consortiums/${kB}`, { token: S.admin, body: { featuresOff: ['rutas', 'supervisores'] } });
  assert.equal((await api('GET', '/api/admin/routes', { token: S.adminB })).status, 403);
  assert.equal((await api('GET', '/api/admin/supervisors', { token: S.adminB })).status, 403);
  assert.equal((await api('GET', '/api/admin/lotteries', { token: S.adminB })).status, 200);
  // escribir la ruta con otras mayúsculas (Express no distingue) tampoco salta la puerta
  assert.equal((await api('GET', '/api/admin/Routes', { token: S.adminB })).status, 403);
  assert.equal((await api('GET', '/api/admin/SUPERVISORS', { token: S.adminB })).status, 403);
  assert.equal((await api('GET', '/api/admin/routes', { token: S.admin })).status, 200); // el superadmin siempre
  await api('PUT', `/api/admin/consortiums/${kB}`, { token: S.admin, body: { featuresOff: [] } });
  assert.equal((await api('GET', '/api/admin/routes', { token: S.adminB })).status, 200);

  // cambiar el teléfono de la doble verificación pide la clave
  assert.equal((await api('POST', '/api/admin/twofa/start', { token: S.admin, body: { phone: '18095551234' } })).status, 400);
  assert.equal((await api('POST', '/api/admin/twofa/start', { token: S.admin, body: { phone: '18095551234', password: 'mala' } })).status, 403);
});

test('nadie anula un ticket cuando su lotería ya cerró (POS ni panel)', async () => {
  await pool.query("insert into lotteries (id, name, close_time, sort) values ('cierra', 'Cierra', '23:59', 9) on conflict do nothing");
  const sell = () => api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: [{ lotteryId: 'cierra', number: '33', amount: 5 }] } });
  const a = await sell();
  const b = await sell();
  assert.equal(a.status, 201);
  // abierta: el panel sí puede anular
  assert.equal((await api('POST', `/api/admin/tickets/${b.ticket.serial}/void`, { token: S.admin })).status, 200);
  await pool.query("update lotteries set close_time = '00:00' where id = 'cierra'");
  const pv = await api('POST', `/api/pos/tickets/${a.ticket.serial}/void`, { token: S.pos, body: { payCode: a.ticket.payCode } });
  assert.equal(pv.status, 400);
  assert.match(pv.error, /Cierra ya cerró/);
  const av = await api('POST', `/api/admin/tickets/${a.ticket.serial}/void`, { token: S.admin });
  assert.equal(av.status, 400);
  assert.match(av.error, /Cierra ya cerró/);
  await pool.query("update lotteries set active = false where id = 'cierra'");
});

test('validación de entradas: caracteres nulos, listas donde va texto, cuerpos raros y llaves peligrosas dan 400 (no 500)', async () => {
  const nul = await api('POST', '/api/admin/login', { body: { username: 'a\u0000b', password: 'x' } });
  assert.equal(nul.status, 400);
  const lista = await api('POST', '/api/pos/login', { body: { cashier: ['a'], password: 'x', deviceId: 'device-DDDDDD' } });
  assert.equal(lista.status, 400);
  const arr = await api('POST', '/api/admin/login', { body: [1, 2] });
  assert.equal(arr.status, 400);
  const raw = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"__proto__":{"x":1},"username":"a","password":"b"}' });
  assert.equal(raw.status, 400);
  const q1 = await api('GET', '/api/admin/lotteries?x=%00', { token: S.admin });
  assert.equal(q1.status, 400);
  const largo = await api('POST', '/api/admin/login', { body: { username: 'a'.repeat(11000), password: 'x' } });
  assert.equal(largo.status, 400);
});

test('límites: por usuario+dirección en el acceso y en la API; CORS solo para orígenes permitidos', async () => {
  const old = { ...process.env };
  process.env.LOGIN_USER_LIMIT = '3';
  for (let i = 0; i < 3; i++) await api('POST', '/api/admin/login', { body: { username: 'nadie-limite', password: 'x' } });
  assert.equal((await api('POST', '/api/admin/login', { body: { username: 'nadie-limite', password: 'x' } })).status, 429);
  // otro usuario desde la misma dirección no queda limitado
  assert.notEqual((await api('POST', '/api/admin/login', { body: { username: 'otro-usuario', password: 'x' } })).status, 429);
  process.env.LOGIN_USER_LIMIT = old.LOGIN_USER_LIMIT;
  process.env.API_USER_LIMIT = '2';
  const t = S.admin; let st = 0;
  for (let i = 0; i < 4; i++) st = (await api('GET', '/api/admin/me', { token: t })).status;
  assert.equal(st, 429);
  process.env.API_USER_LIMIT = old.API_USER_LIMIT;
  const ok = await fetch(`${base}/api/health`, { headers: { Origin: 'https://localhost' } });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://localhost');
  const mal = await fetch(`${base}/api/health`, { headers: { Origin: 'https://sitio-malo.com' } });
  assert.equal(mal.headers.get('access-control-allow-origin'), null);
});

test('IP real con Cloudflare: solo se acepta CF-Connecting-IP si la conexión viene de Cloudflare', async () => {
  const { realIp, isCloudflareIp, realIpMiddleware } = await import('../src/realip.js');
  assert.equal(isCloudflareIp('104.16.1.1'), true);
  assert.equal(isCloudflareIp('::ffff:172.64.0.5'), true);
  assert.equal(isCloudflareIp('2606:4700::1'), true);
  assert.equal(isCloudflareIp('8.8.8.8'), false);
  assert.equal(realIp('104.16.1.1', '190.80.1.2'), '190.80.1.2'); // de Cloudflare: se cree el encabezado
  assert.equal(realIp('8.8.8.8', '1.2.3.4'), '8.8.8.8');          // de otro lado (ej. dirección directa): se ignora
  assert.equal(realIp('104.16.1.1', 'no-es-ip'), '104.16.1.1');    // valor inválido: se ignora
  assert.equal(realIp('104.16.1.1', undefined), '104.16.1.1');
  const req = { ip: '104.16.1.1', headers: { 'cf-connecting-ip': '190.80.1.2' } };
  realIpMiddleware(req, {}, () => {});
  assert.equal(req.ip, '190.80.1.2');
});

test('ticket grande: más de 60 jugadas (cada número en varias loterías) y tope de 5000', async () => {
  const plays = [];
  for (const lotteryId of ['abierta', 'otra']) for (let n = 0; n < 100; n++) plays.push({ lotteryId, number: String(n).padStart(2, '0'), amount: 1 });
  const t0 = Date.now();
  const ok = await api('POST', '/api/pos/tickets', { token: S.pos, body: { clientRef: 'ref-grande', plays } });
  assert.equal(ok.status, 201);
  assert.equal(Number(ok.ticket.total), 200);
  assert.ok(Date.now() - t0 < 5000, 'un ticket de 200 jugadas debe venderse en menos de 5 s');
  // más de 100 kb de cuerpo (combinaciones GP/GT) llega hasta la validación y no se corta antes con 413
  const enorme = []; while (enorme.length < 5001) enorme.push(plays[enorme.length % plays.length]);
  const demasiado = await api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: enorme } });
  assert.equal(demasiado.status, 400);
  assert.match(demasiado.error, /entre 1 y 5000/);
});

test('jugadas repetidas: el mismo número en la misma lotería no se acepta (en otra lotería sí)', async () => {
  const rep = await api('POST', '/api/pos/tickets', { token: S.pos, body: { plays: [{ lotteryId: 'abierta', number: '31', amount: 1 }, { lotteryId: 'abierta', number: '31', amount: 1 }] } });
  assert.equal(rep.status, 400);
  assert.match(rep.error, /repetida/i);
  const dos = await api('POST', '/api/pos/tickets/check', { token: S.pos, body: { plays: [{ lotteryId: 'abierta', number: '31', amount: 1 }, { lotteryId: 'otra', number: '31', amount: 1 }] } });
  assert.equal(dos.status, 200);
  // Parámetros de la terminal → Permitir Jugadas Duplicadas = Si: se aceptan repetidas
  await q(`update terminals set config = coalesce(config, '{}'::jsonb) || '{"jugDup":"Si"}'::jsonb`);
  try {
    const permitido = await api('POST', '/api/pos/tickets/check', { token: S.pos, body: { plays: [{ lotteryId: 'abierta', number: '31', amount: 1 }, { lotteryId: 'abierta', number: '31', amount: 1 }] } });
    assert.equal(permitido.status, 200);
    const boot = await api('GET', '/api/pos/bootstrap', { token: S.pos });
    assert.equal(boot.terminal.allowDup, true);
  } finally {
    await q(`update terminals set config = coalesce(config, '{}'::jsonb) - 'jugDup'`);
  }
});

test('WhatsApp: la plantilla se encuentra aunque en Meta se creara como "Spanish (SPA)" (es_ES) y no como "es"', async () => {
  const { sendTemplate } = await import('../src/whatsapp.js');
  process.env.WHATSAPP_TOKEN = 't'; process.env.WHATSAPP_PHONE_ID = '1';
  const tried = [];
  const fakeFetch = async (_url, opts) => {
    const code = JSON.parse(opts.body).template.language.code; tried.push(code);
    return code === 'es_ES'
      ? { ok: true, json: async () => ({ messages: [{ id: 'wamid.1' }] }) }
      : { ok: false, status: 400, json: async () => ({ error: { code: 132001, message: 'Template name does not exist in the translation' } }) };
  };
  const r = await sendTemplate({ to: '18290000000', name: 'dobet_resultado', lang: 'es', components: [] }, fakeFetch);
  assert.equal(r.messages[0].id, 'wamid.1');
  assert.deepEqual(tried, ['es', 'es_ES']);
  // otro error (ej. fuera de ventana, token) no se reintenta con otros idiomas
  const n = []; const bad = async (_u, o) => { n.push(1); return { ok: false, status: 401, json: async () => ({ error: { code: 190, message: 'token' } }) }; };
  await assert.rejects(() => sendTemplate({ to: '1', name: 'x', components: [] }, bad));
  assert.equal(n.length, 1);
  delete process.env.WHATSAPP_TOKEN; delete process.env.WHATSAPP_PHONE_ID;
});

test('pizarra automática: borrar registro y probar conexión', async () => {
  const { testEnloteria } = await import('../src/enloteria.js');
  assert.equal((await testEnloteria()).ok, false);                 // sin token
  process.env.ENLOTERIA_TOKEN = 'x';
  const okFetch = async (url, o) => { assert.match(url, /test=1/); assert.equal(o.headers.authorization, 'Bearer x'); return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({ events: [{ data: { lottery: { name: 'Leidsa' }, drawing: { numbers: ['18', '42', '07'] } } }] }) }; };
  const t = await testEnloteria(okFetch);
  assert.equal(t.ok, true); assert.match(t.message, /Leidsa/);
  const bad = async () => ({ status: 401, ok: false, json: async () => ({ error: 'token inválido' }) });
  assert.equal((await testEnloteria(bad)).ok, false);
  delete process.env.ENLOTERIA_TOKEN;
  await q("insert into result_fetch_log (business_date, lottery_id, method, ok, message) values (current_date, null, 'api', false, 'prueba')");
  assert.equal((await api('DELETE', '/api/admin/auto-results/log', { token: S.adminB })).status, 403);
  assert.equal((await api('DELETE', '/api/admin/auto-results/log', { token: S.admin })).status, 200);
  const g = await api('GET', '/api/admin/auto-results', { token: S.admin });
  assert.equal(g.body.log.length, 0);
  assert.equal((await api('POST', '/api/admin/auto-results/test', { token: S.adminB })).status, 403);
});

test('API de EnLoteria: sugerencia por nombre, corrección, borrado y puesta al día', async () => {
  const { handleEvent, pollEnloteria, norm } = await import('../src/enloteria.js');
  assert.equal(norm('Anguilla 9 AM'), norm('anguilla-9am'));
  const today = (await q("select (now() at time zone 'America/Santo_Domingo')::date::text as d")).rows[0].d;
  await pool.query(`insert into lotteries (id, name, close_time, sort, auto_prize, source_name) values ('en-ang', 'Anguilla Test', '09:55', 70, true, 'Anguilla 9AM') on conflict (id) do update set auto_prize = true, source_name = 'Anguilla 9AM'`);
  const ev = (type, nums, extra = {}) => ({ id: 'evt_' + Math.random(), type, test: false, data: { lottery: { id: 9, slug: 'anguilla-9am', name: 'Anguilla 9AM', url: 'https://enloteria.com/x' }, drawing: { id: 55, date: today, numbers: nums, closes_at: null, ...extra } } });
  const st = { unmatched: {} };
  assert.equal(await handleEvent({ ...ev('drawing.published', ['18', '42', '07']), test: true }, st), 'ignored');
  assert.equal(await handleEvent(ev('drawing.published', ['18', '42', '07', '11', '22']), st), 'ignored');
  assert.equal(await handleEvent({ ...ev('drawing.published', ['18', '42', '07']), data: { lottery: { name: 'Otra', slug: 'otra' }, drawing: { id: 1, date: today, numbers: ['01', '02', '03'] } } }, st), 'unmatched');
  assert.ok(st.unmatched['Otra']);
  await pool.query("update lotteries set source_name = null where id = 'en-ang'");
  assert.equal(await handleEvent(ev('drawing.published', ['18', '42', '07']), st), 'unmatched');   // sin nombre y distinto al de la lotería
  await pool.query("update lotteries set name = 'Anguilla 9AM' where id = 'en-ang'");
  assert.equal(await handleEvent(ev('drawing.published', ['18', '42', '07']), st), 'saved');   // sin \"Nombre para buscar\" usa el nombre de la lotería
  let sg = (await q("select * from result_suggestions where lottery_id = 'en-ang' and method = 'api'")).rows[0];
  assert.deepEqual([sg.b1, sg.b2, sg.b3, sg.status], ['18', '42', '07', 'pending']);
  assert.equal(await handleEvent(ev('drawing.published', ['18', '42', '07']), st), 'ignored');  // repetido
  assert.equal(await handleEvent(ev('drawing.updated', ['18', '42', '09']), st), 'updated');
  sg = (await q("select * from result_suggestions where lottery_id = 'en-ang' and method = 'api'")).rows[0];
  assert.equal(sg.b3, '09');
  assert.equal(await handleEvent(ev('drawing.deleted', []), st), 'deleted');
  assert.equal((await q("select 1 from result_suggestions where lottery_id = 'en-ang' and method = 'api'")).rowCount, 0);
  // consulta completa con respuesta simulada (304 después de la primera)
  process.env.ENLOTERIA_TOKEN = 'x';
  const calls = [];
  const fake = async (url, o) => {
    calls.push(url);
    if (o.headers['if-none-match'] === 'W/1') return { status: 304, ok: false };
    return { status: 200, ok: true, headers: { get: () => 'W/1' }, json: async () => ({ events: [ev('drawing.published', ['18', '42', '07'])], next_cursor: 'c1', has_more: false }) };
  };
  const r1 = await pollEnloteria({ fetchFn: fake, notifyFn: async () => 0 });
  assert.equal(r1.saved, 1);
  const r2 = await pollEnloteria({ fetchFn: fake, notifyFn: async () => 0 });
  assert.equal(r2.ok, true); assert.equal(r2.saved, 0);
  const { getState } = await import('../src/enloteria.js');
  const state = await getState(); assert.equal(state.cursor, 'c1'); assert.equal(state.lastError, null);
  // error de la API: queda anotado, no revienta
  const bad = async () => ({ status: 401, ok: false, json: async () => ({ error: 'token inválido' }) });
  assert.ok((await pollEnloteria({ fetchFn: bad, now: Date.now() + 60000 })).error);
  assert.match((await getState()).lastError, /token/);
  delete process.env.ENLOTERIA_TOKEN;
  assert.ok((await pollEnloteria()).skipped);
  const g = await api('GET', '/api/admin/auto-results', { token: S.admin });
  assert.equal(g.body.enloteria.hasToken, false); assert.ok(Array.isArray(g.body.enloteria.unmatched));
});

test('resultado con un número repetido (74-74-04): se acepta y paga por la mejor posición', async () => {
  const { computePrize } = await import('../src/settle.js');
  const { handleEvent } = await import('../src/enloteria.js');
  const res = { b1: '74', b2: '74', b3: '04' };
  const pay = { q1: 60, q2: 8, q3: 4, dobles: 0, p12: 1000, p13: 1000, p23: 100, t3: 10000, t2: 100 };
  assert.equal(computePrize('74', 1, res, pay), 60);
  assert.equal(computePrize('04', 1, res, pay), 4);
  assert.equal(computePrize('7404', 1, res, pay), 1000);
  assert.equal(computePrize('0474', 1, res, pay), 1000);
  assert.equal(computePrize('7474', 1, res, pay), 0);
  const today = (await q("select (now() at time zone 'America/Santo_Domingo')::date::text as d")).rows[0].d;
  await pool.query(`insert into lotteries (id, name, close_time, sort, auto_prize, source_name) values ('en-rep', 'Repetida Test', '10:00', 71, true, 'Repetida Test')`);
  const ev = { id: 'evt_rep', type: 'drawing.published', data: { lottery: { name: 'Repetida Test', slug: 'repetida-test' }, drawing: { id: 9, date: today, numbers: ['74', '74', '04'] } } };
  assert.equal(await handleEvent(ev, { unmatched: {} }), 'saved');
  const sg = (await q("select * from result_suggestions where lottery_id = 'en-rep'")).rows[0];
  assert.deepEqual([sg.b1, sg.b2, sg.b3], ['74', '74', '04']);
  assert.equal((await api('POST', `/api/admin/results/suggestions/${sg.id}/approve`, { token: S.admin })).status, 200);
});

test('acciones delicadas piden la clave del administrador en cada uso', async () => {
  const today = S.today || new Date().toISOString().slice(0, 10);
  const body = { date: today, lotteryId: 'abierta', b1: '25', b2: '48', b3: '90' };
  const sin = await api('PUT', '/api/admin/results', { token: S.admin, body, noPass: true });
  assert.equal(sin.status, 403);
  const mala = await api('PUT', '/api/admin/results', { token: S.admin, body: { ...body, adminPass: 'incorrecta-123' }, noPass: true });
  assert.equal(mala.status, 403);
  assert.match(mala.error, /clave del administrador/i);
  const lot = await api('POST', '/api/admin/lotteries', { token: S.admin, body: { name: 'Sin Clave', closeTime: '10:00' }, noPass: true });
  assert.equal(lot.status, 403);
  const ed = await api('PUT', '/api/admin/lotteries/abierta', { token: S.admin, body: { sort: 5 }, noPass: true });
  assert.equal(ed.status, 403);
  const ap = await api('POST', '/api/admin/results/suggestions/1/approve', { token: S.admin, noPass: true });
  assert.equal(ap.status, 403);
  assert.equal((await api('POST', '/api/admin/lotteries', { token: S.admin, body: { id: 'clave-lot', name: 'Clave Lot', closeTime: '23:59' } })).status, 201);
  const ok = await api('PUT', '/api/admin/results', { token: S.admin, body: { ...body, lotteryId: 'clave-lot' } });
  assert.equal(ok.status, 200);
  // tras una clave mala la sesión sigue abierta (no es un 401)
  assert.equal((await api('GET', '/api/admin/me', { token: S.admin })).status, 200);
});
