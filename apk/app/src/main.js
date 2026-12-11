import {
  $, esc, money, uuid, toast, openModal, closeModal, confirmModal, busy, drParts, fmt12,
} from './util.js';
import {
  getPref, setPref, delPref, getDeviceId, configureApi, normalizeUrl, get, post,
} from './api.js';
import {
  WIDTH, PRINTER_LABELS, ticketReceipt, summaryReceipt, testReceipt, rechargeReceipt, printLines, scanBluetooth, connectBluetooth,
} from './printer.js';

const VERSION = '1.0.0';
const TYPE_LABEL = { quiniela: 'Quiniela', pale: 'Palé', tripleta: 'Tripleta' };
const showNumber = (n) => n.match(/../g).join('-');

const S = {
  cfg: { serverUrl: 'https://dobet-api.onrender.com', lastUser: '', printer: { type: '', address: '', name: '' } },
  mode: 'pos',
  screen: 'login',
  deviceId: '',
  boot: null,
  tab: 'sell',
  cart: [],
  sel: new Set(),
  clientRef: null,
  offset: 0,
  online: true,
  chipSig: '',
};

const app = () => $('#app');
const nowMs = () => Date.now() + S.offset;
const saveCfg = () => setPref('cfg', S.cfg);

function printerSettings() {
  const type = S.cfg.printer.type || S.boot?.terminal?.printerType || 'bt58';
  return { type, address: S.cfg.printer.address };
}

// =====================================================================  arranque
async function init() {
  S.cfg = { ...S.cfg, ...(await getPref('cfg', {})) };
  S.cfg.printer = { type: '', address: '', name: '', ...(S.cfg.printer || {}) };
  S.deviceId = await getDeviceId();
  configureApi({ url: S.cfg.serverUrl, authLost });

  const session = await getPref('session');
  if (session?.token && S.cfg.serverUrl) {
    S.mode = session.mode;
    configureApi({ tok: session.token });
    await enterSession();
  } else {
    showLogin();
  }
  setInterval(tick, 1000);
  setInterval(heartbeat, 60000);
}

async function authLost(msg) {
  await delPref('session');
  configureApi({ tok: '' });
  S.boot = null;
  showLogin(msg);
}

async function enterSession() {
  try {
    if (S.mode === 'pos') {
      await loadBoot();
      S.screen = 'pos'; S.tab = 'sell';
    } else {
      S.screen = 'collector'; S.tab = 'bancas';
    }
    render();
  } catch (e) {
    if (e.status === 0) showOffline(e.message);
    else showLogin(e.message);
  }
}

async function loadBoot() {
  const b = await get('/api/pos/bootstrap');
  S.boot = b;
  S.offset = new Date(b.serverTime).getTime() - Date.now();
  S.online = true;
  for (const id of [...S.sel]) if (!b.lotteries.find((l) => l.id === id)) S.sel.delete(id);
}

// =====================================================================  acceso
function showLogin(errMsg = '') {
  S.screen = 'login';
  const pos = S.mode === 'pos';
  app().innerHTML = `
    <div class="login">
      <div class="logo"><div class="brand">DO<b>bet</b></div><div class="bars"></div></div>
      <div class="seg">
        <button data-act="mode" data-v="pos" class="${pos ? 'on' : ''}">Terminal POS</button>
        <button data-act="mode" data-v="collector" class="${pos ? '' : 'on'}">Cobrador</button>
      </div>
      <div class="card">
        <label class="f">Dirección del servidor</label>
        <input id="lg-url" class="in" inputmode="url" autocapitalize="off" autocomplete="off" placeholder="https://api.tudominio.com" value="${esc(S.cfg.serverUrl)}">
        <label class="f">${pos ? 'Usuario (código de banca)' : 'Usuario'}</label>
        <input id="lg-user" class="in" autocapitalize="off" autocomplete="off" value="${esc(S.cfg.lastUser)}">
        <label class="f">${pos ? 'Clave' : 'PIN'}</label>
        <input id="lg-pass" class="in" type="password" autocomplete="off" ${pos ? '' : 'inputmode="numeric"'}>
        ${pos ? `
        <label class="f">Código de Validación</label>
        <input id="lg-pair" class="in mono" autocapitalize="characters" autocomplete="off" placeholder="DOBET-XXXX-XXXX">
        <div class="note">Solo se pide la primera vez, para enlazar este teléfono a la terminal. Si ya está enlazado, déjelo vacío.</div>` : ''}
        <div id="lg-err" class="err ${errMsg ? '' : 'hidden'}">${esc(errMsg)}</div>
        <button class="btn block" id="lg-go" data-act="login" style="margin-top:14px">Entrar</button>
      </div>
      <div class="note center">v${VERSION} · ID del dispositivo:<br><span class="mono">${esc(S.deviceId)}</span></div>
    </div>`;
}

function showOffline(msg) {
  S.screen = 'offline';
  app().innerHTML = `
    <div class="login center">
      <div class="logo"><div class="brand">DO<b>bet</b></div><div class="bars"></div></div>
      <div class="card">
        <h3>Sin conexión</h3>
        <p>${esc(msg || 'No se pudo conectar con el servidor.')}</p>
        <button class="btn block" data-act="retry">Reintentar</button>
        <button class="btn gray block" data-act="logout" style="margin-top:8px">Cambiar de usuario</button>
      </div>
    </div>`;
}

async function doLogin(btn) {
  const err = $('#lg-err');
  err.classList.add('hidden');
  const pos = S.mode === 'pos';
  try {
    const url = normalizeUrl($('#lg-url').value);
    const user = $('#lg-user').value.trim();
    const pass = $('#lg-pass').value;
    if (!user || !pass) throw new Error(pos ? 'Ingrese usuario y clave' : 'Ingrese usuario y PIN');
    busy(btn, true, 'Entrando…');
    configureApi({ url, tok: '' });
    let res;
    if (pos) {
      res = await post('/api/pos/login', {
        cashier: user, password: pass, deviceId: S.deviceId,
        pairCode: ($('#lg-pair').value || '').trim() || undefined,
      }, { auth: false });
    } else {
      res = await post('/api/collector/login', { username: user, pin: pass }, { auth: false });
    }
    S.cfg.serverUrl = url; S.cfg.lastUser = user;
    await saveCfg();
    await setPref('session', { mode: S.mode, token: res.token });
    configureApi({ tok: res.token });
    S.cart = []; S.sel = new Set(); S.clientRef = null;
    await enterSession();
  } catch (e) {
    err.textContent = e.message;
    err.classList.remove('hidden');
    busy(btn, false);
  }
}

async function logout() {
  await delPref('session');
  configureApi({ tok: '' });
  S.boot = null; S.cart = []; S.sel = new Set();
  showLogin();
}

// =====================================================================  estructura
function render() {
  if (S.screen === 'pos') renderShell([
    ['sell', '🎟', 'Vender'], ['tickets', '🧾', 'Tickets'],
    // la pestaña de recargas solo aparece si el consorcio las tiene activadas
    ...(S.boot?.recharges ? [['recharges', '📱', 'Recargas']] : []),
    ['results', '🎯', 'Resultados'], ['summary', '📊', 'Resumen'], ['settings', '⚙️', 'Ajustes'],
  ]);
  else if (S.screen === 'collector') renderShell([
    ['bancas', '🏪', 'Bancas'], ['moves', '💵', 'Movimientos'], ['out', '🚪', 'Salir'],
  ]);
}

function renderShell(items) {
  const b = S.boot;
  const head = S.screen === 'pos' && b
    ? `<div class="meta grow"><b>${esc(b.banca.code)} · ${esc(b.banca.name)}</b><br>${esc(b.terminal.name)}</div>`
    : '<div class="meta grow"><b>Cobrador</b></div>';
  app().innerHTML = `
    <div class="topbar">
      <div class="brand">DO<b>bet</b></div>
      ${head}
      <div class="right"><div class="clock mono" id="clock">--:--:--</div>
        <div class="meta"><span class="dot ${S.online ? '' : 'off'}" id="net"></span>${S.online ? 'En línea' : 'Sin red'}</div></div>
    </div>
    <div class="view" id="view"></div>
    <div class="nav">${items.map(([id, ic, lb]) =>
    `<button data-act="tab" data-v="${id}" class="${S.tab === id ? 'on' : ''}"><span class="ic">${ic}</span>${lb}</button>`).join('')}</div>`;
  tick();
  renderTab();
}

function renderTab() {
  S.chipSig = '';
  const fn = {
    sell: viewSell, tickets: viewTickets, results: viewResults, summary: viewSummary, settings: viewSettings, recharges: viewRecharges,
    bancas: viewBancas, moves: viewMoves,
  }[S.tab];
  if (fn) fn();
}

function setTab(id) {
  if (id === 'out') { logout(); return; }
  S.tab = id;
  document.querySelectorAll('.nav button').forEach((b) => b.classList.toggle('on', b.dataset.v === id));
  renderTab();
}

function view() { return $('#view'); }
const loading = () => { view().innerHTML = '<div class="empty">Cargando…</div>'; };
function failed(e, retry) {
  view().innerHTML = `<div class="card center"><p>${esc(e.message)}</p><button class="btn" data-act="${retry}">Reintentar</button></div>`;
}

// =====================================================================  reloj y latido
let tickN = 0;
function tick() {
  const c = $('#clock');
  if (c) { const p = drParts(nowMs()); c.textContent = `${p.hh}:${p.mm}:${p.ss}`; }
  if (S.screen === 'pos' && S.tab === 'sell' && ++tickN % 10 === 0) updateChips();
}

async function heartbeat() {
  if (S.screen !== 'pos' && S.screen !== 'collector') return;
  try {
    if (S.screen === 'pos') {
      const r = await post('/api/pos/ping');
      S.offset = new Date(r.serverTime).getTime() - Date.now();
    } else {
      await get('/api/collector/moves');
    }
    S.online = true;
  } catch (e) {
    if (e.status === 0) S.online = false;
  }
  const net = $('#net');
  if (net) { net.className = `dot ${S.online ? '' : 'off'}`; net.parentElement.lastChild.textContent = S.online ? 'En línea' : 'Sin red'; }
}

// =====================================================================  VENDER
function isOpen(l) {
  const p = drParts(nowMs());
  return l.open && `${p.hh}:${p.mm}` < l.closeTime;
}

function viewSell() {
  view().innerHTML = `
    <div class="card"><h3>Loterías</h3>
      <div class="chips" id="chips"></div>
      <div class="quick"><button data-act="sel-all">Todas abiertas</button><button data-act="sel-none">Ninguna</button></div>
    </div>
    <div class="card"><h3>Jugada</h3>
      <div class="row">
        <input id="num" class="in big mono" inputmode="numeric" maxlength="6" placeholder="Número" autocomplete="off">
        <input id="amt" class="in big" inputmode="decimal" placeholder="Monto" autocomplete="off">
      </div>
      <div class="note" id="numhint">2 dígitos = Quiniela · 4 = Palé · 6 = Tripleta</div>
      <div class="quick">${[5, 10, 20, 50, 100].map((v) => `<button data-act="quick" data-v="${v}">${v}</button>`).join('')}</div>
      <button class="btn block" data-act="add" style="margin-top:10px">Agregar jugada</button>
    </div>
    <div class="card"><h3>Ticket</h3><div id="cart"></div></div>`;
  updateChips();
  updateCart();
  $('#num').addEventListener('input', (e) => {
    e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
    const n = e.target.value.length;
    $('#numhint').textContent = n === 0 ? '2 dígitos = Quiniela · 4 = Palé · 6 = Tripleta'
      : [2, 4, 6].includes(n) ? `${TYPE_LABEL[{ 2: 'quiniela', 4: 'pale', 6: 'tripleta' }[n]]}: ${showNumber(e.target.value)}`
        : 'Complete 2, 4 o 6 dígitos';
  });
  $('#amt').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/[^\d.,]/g, ''); });
}

function updateChips() {
  const box = $('#chips');
  if (!box || !S.boot) return;
  const lots = S.boot.lotteries;
  const sig = lots.map((l) => `${l.id}:${isOpen(l) ? 1 : 0}:${S.sel.has(l.id) ? 1 : 0}`).join('|');
  if (sig === S.chipSig) return;
  S.chipSig = sig;
  for (const l of lots) if (!isOpen(l)) S.sel.delete(l.id);
  box.innerHTML = lots.map((l) => {
    const open = isOpen(l);
    return `<button class="chip ${S.sel.has(l.id) ? 'on' : ''} ${open ? '' : 'closed'}" data-act="chip" data-id="${esc(l.id)}" ${open ? '' : 'disabled'}>
      ${esc(l.name)}<small>${open ? 'Cierra ' : 'Cerró '}${fmt12(l.closeTime)}</small></button>`;
  }).join('');
}

function cartTotal() { return Math.round(S.cart.reduce((s, p) => s + p.amount, 0) * 100) / 100; }

function updateCart() {
  const box = $('#cart');
  if (!box) return;
  if (!S.cart.length) { box.innerHTML = '<div class="empty">Aún no hay jugadas</div>'; return; }
  const names = Object.fromEntries(S.boot.lotteries.map((l) => [l.id, l.name]));
  box.innerHTML = `<div class="list">${S.cart.map((p, i) => `
    <div class="item"><div class="grow"><b class="mono">${esc(showNumber(p.number))}</b> <span class="tag">${TYPE_LABEL[p.type]}</span>
      <div class="muted" style="font-size:12px">${esc(names[p.lotteryId] || p.lotteryId)}</div></div>
      <div><b>${money(p.amount)}</b></div>
      <button class="btn gray sm" data-act="rm" data-i="${i}" aria-label="Quitar">✕</button></div>`).join('')}</div>
    <div class="total"><span>TOTAL</span><span>RD$ ${money(cartTotal())}</span></div>
    <div class="row" style="margin-top:10px">
      <button class="btn gray" data-act="clear">Vaciar</button>
      <button class="btn green grow" data-act="sell" id="sell-btn">Vender e imprimir</button>
    </div>`;
}

function addPlay() {
  const number = $('#num').value;
  const amount = Math.round(Number(String($('#amt').value).replace(',', '.')) * 100) / 100;
  if (![2, 4, 6].includes(number.length)) return toast('El número debe tener 2, 4 o 6 dígitos', 'bad');
  const parts = number.match(/../g);
  if (new Set(parts).size !== parts.length) return toast('No se pueden repetir números dentro de la jugada', 'bad');
  if (!Number.isFinite(amount) || amount < 1) return toast('Ingrese un monto válido (mínimo 1)', 'bad');
  const max = S.boot.banca.maxPlay;
  if (max > 0 && amount > max) return toast(`El monto máximo por jugada es ${money(max)}`, 'bad');
  const lots = [...S.sel];
  if (!lots.length) return toast('Seleccione al menos una lotería', 'bad');
  if (S.cart.length + lots.length > 60) return toast('Máximo 60 jugadas por ticket', 'bad');
  const type = { 2: 'quiniela', 4: 'pale', 6: 'tripleta' }[number.length];
  for (const lotteryId of lots) S.cart.push({ lotteryId, number, type, amount });
  S.clientRef = null;
  $('#num').value = '';
  $('#numhint').textContent = '2 dígitos = Quiniela · 4 = Palé · 6 = Tripleta';
  $('#num').focus();
  updateCart();
}

async function sell(btn) {
  if (!S.cart.length) return;
  if (!S.clientRef) S.clientRef = uuid();
  busy(btn, true, 'Procesando…');
  try {
    const plays = S.cart.map(({ lotteryId, number, amount }) => ({ lotteryId, number, amount }));
    const { ticket } = await post('/api/pos/tickets', { clientRef: S.clientRef, plays });
    S.clientRef = null; S.cart = [];
    updateCart();
    toast(`Ticket ${ticket.serial} vendido`, 'ok');
    await printTicket(ticket, false);
  } catch (e) {
    // Si fue un error de red se conserva clientRef: el reintento no duplica el ticket.
    if (e.status !== 0) S.clientRef = null;
    toast(e.message, 'bad');
    if (e.status === 400) loadBoot().then(updateChips).catch(() => {});
    busy(btn, false);
  }
}

async function printTicket(ticket, copy) {
  try {
    const s = printerSettings();
    await printLines(ticketReceipt(ticket, S.boot, WIDTH[s.type], { copy }), s);
  } catch (e) {
    toast(`No se pudo imprimir: ${e.message || e}`, 'bad');
    showTicket(ticket.serial);
  }
}

// =====================================================================  TICKETS
async function viewTickets() {
  view().innerHTML = `
    <div class="card"><h3>Buscar ticket</h3>
      <div class="row"><input id="srch" class="in mono" placeholder="Número de ticket" autocapitalize="off" autocomplete="off">
      <button class="btn" data-act="search">Buscar</button></div></div>
    <div class="card"><h3>Tickets de hoy</h3><div id="tk-list"><div class="empty">Cargando…</div></div></div>`;
  try {
    const { tickets } = await get('/api/pos/tickets');
    const box = $('#tk-list');
    if (!box) return;
    box.innerHTML = tickets.length ? `<div class="list">${tickets.map((t) => `
      <div class="item" data-act="open-ticket" data-serial="${esc(t.serial)}" style="cursor:pointer">
        <div class="grow"><b class="mono" style="font-size:13px">${esc(t.serial)}</b>
          <div class="muted" style="font-size:12px">${esc(t.printedAt)}</div></div>
        <div class="right"><b>${money(t.total)}</b><br>${statusTag(t)}</div></div>`).join('')}</div>`
      : '<div class="empty">No hay tickets hoy</div>';
  } catch (e) { if ($('#tk-list')) $('#tk-list').innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

function statusTag(t) {
  if (t.status === 'void') return '<span class="tag bad">Anulado</span>';
  if (t.status === 'paid') return '<span class="tag paid">Pagado</span>';
  if (t.prizeTotal > 0 && t.allSettled) return '<span class="tag ok">Ganador</span>';
  if (t.prizeTotal > 0) return '<span class="tag warn">Premio parcial</span>';
  return '<span class="tag">Vigente</span>';
}

async function showTicket(serial) {
  let t;
  try { ({ ticket: t } = await get(`/api/pos/tickets/${encodeURIComponent(serial)}`)); }
  catch (e) { toast(e.message, 'bad'); return; }
  const perms = S.boot.terminal.perms;
  const canPay = t.status === 'valid' && t.allSettled && t.prizeTotal > 0 && perms.pay;
  const canVoid = t.status === 'valid' && perms.void;
  openModal(`
    <h2 class="mono" style="font-size:15px">${esc(t.serial)}</h2>
    <div class="muted" style="margin-bottom:8px">${esc(t.printedAt)} · ${statusTag(t)}</div>
    <table class="t"><thead><tr><th>Lotería</th><th>Jugada</th><th class="right">Monto</th><th class="right">Premio</th></tr></thead><tbody>
    ${t.plays.map((p) => `<tr><td>${esc(p.lottery)}</td><td class="mono">${esc(showNumber(p.number))}<br><span class="muted" style="font-size:11px">${TYPE_LABEL[p.type]}</span></td>
      <td class="right">${money(p.amount)}</td><td class="right">${p.settled ? (p.prize > 0 ? `<b style="color:var(--green)">${money(p.prize)}</b>` : '—') : '<span class="muted">pend.</span>'}</td></tr>`).join('')}
    </tbody></table>
    <div class="total"><span>Total jugado</span><span>${money(t.total)}</span></div>
    ${t.prizeTotal > 0 ? `<div class="total" style="color:var(--green)"><span>Premio</span><span>${money(t.prizeTotal)}</span></div>` : ''}
    <div class="row" style="margin-top:12px;flex-wrap:wrap">
      <button class="btn gray grow" data-act="reprint" data-serial="${esc(t.serial)}">Reimprimir</button>
      ${canVoid ? `<button class="btn red grow" data-act="void" data-serial="${esc(t.serial)}">Anular</button>` : ''}
      ${canPay ? `<button class="btn green grow" data-act="pay" data-serial="${esc(t.serial)}" data-amt="${t.prizeTotal}">Pagar ${money(t.prizeTotal)}</button>` : ''}
    </div>
    <button class="btn gray block" data-act="close-modal" style="margin-top:8px">Cerrar</button>`);
}

async function ticketAction(kind, serial, amt) {
  const ok = kind === 'void'
    ? await confirmModal('Anular ticket', `¿Anular el ticket ${serial}? Esta acción no se puede deshacer.`, 'Anular')
    : await confirmModal('Pagar premio', `¿Pagar RD$ ${money(amt)} del ticket ${serial}?`, 'Pagar');
  if (!ok) return;
  try {
    const r = await post(`/api/pos/tickets/${encodeURIComponent(serial)}/${kind}`);
    toast(kind === 'void' ? 'Ticket anulado' : `Pagado RD$ ${money(r.paid)}`, 'ok');
    if (S.tab === 'tickets') viewTickets();
  } catch (e) { toast(e.message, 'bad'); }
}

// =====================================================================  RESULTADOS y RESUMEN
async function viewResults() {
  loading();
  try {
    const { date, results } = await get('/api/pos/results');
    view().innerHTML = `<div class="card"><h3>Pizarra · ${esc(date)}</h3>
      <table class="t"><thead><tr><th>Lotería</th><th class="center">1ro</th><th class="center">2do</th><th class="center">3ro</th></tr></thead><tbody>
      ${results.map((r) => `<tr><td>${esc(r.name)}<br><span class="muted" style="font-size:11px">Cierra ${fmt12(r.closeTime)}</span></td>
        ${r.b1 && r.b2 && r.b3
    ? [r.b1, r.b2, r.b3].map((n) => `<td class="center mono"><b>${esc(n)}</b></td>`).join('')
    : '<td colspan="3" class="center muted">Pendiente</td>'}</tr>`).join('')}
      </tbody></table></div>`;
  } catch (e) { failed(e, 'reload'); }
}

let lastSummary = null;
async function viewSummary() {
  loading();
  try {
    const s = await get('/api/pos/summary');
    lastSummary = s;
    view().innerHTML = `<div class="card"><h3>Resumen del día · ${esc(s.date)}</h3>
      <table class="t"><tbody>
        <tr><td>Tickets vendidos</td><td class="right"><b>${s.tickets}</b></td></tr>
        <tr><td>Ventas</td><td class="right"><b>RD$ ${money(s.sales)}</b></td></tr>
        <tr><td>Tickets anulados</td><td class="right">${s.voids} · ${money(s.voidAmount)}</td></tr>
        <tr><td>Premios pagados (${s.paidCount})</td><td class="right"><b>RD$ ${money(s.paidPrizes)}</b></td></tr>
      </tbody></table>
      <div class="total"><span>NETO</span><span>RD$ ${money(s.sales - s.paidPrizes)}</span></div>
      <button class="btn block" data-act="print-summary" style="margin-top:12px">Imprimir resumen</button></div>`;
  } catch (e) { failed(e, 'reload'); }
}

// =====================================================================  RECARGAS
const RC = { ops: [], op: null, clientRef: null };
async function viewRecharges() {
  loading();
  try {
    const [{ operators }, { recharges }] = await Promise.all([get('/api/pos/recharges/operators'), get('/api/pos/recharges')]);
    RC.ops = operators;
    if (!RC.ops.some((o) => o.id === RC.op)) RC.op = RC.ops[0]?.id || null;
    const op = RC.ops.find((o) => o.id === RC.op);
    view().innerHTML = `<div class="card"><h3>Nueva recarga</h3>
      ${RC.ops.length ? `<div class="chips">${RC.ops.map((o) => `<button class="chip ${o.id === RC.op ? 'on' : ''}" data-act="rc-op" data-id="${o.id}">${esc(o.name)}</button>`).join('')}</div>
      <label class="f">Teléfono</label><input id="rc-phone" class="in big mono" style="width:100%" inputmode="numeric" maxlength="12" placeholder="809-000-0000" autocomplete="off">
      <label class="f">Monto ${op ? `(${money(op.min)} a ${money(op.max)})` : ''}</label><input id="rc-amt" class="in big" style="width:100%" inputmode="decimal" placeholder="Monto" autocomplete="off">
      <div class="quick">${[50, 100, 200, 300, 500].map((v) => `<button data-act="rc-quick" data-v="${v}">${v}</button>`).join('')}</div>
      <button class="btn block" data-act="rc-sell" style="margin-top:12px">Recargar e imprimir</button>`
      : '<p>No hay compañías activas. Pida a la oficina que las active.</p>'}</div>
      <div class="card"><h3>Recargas de hoy</h3>
      ${recharges.length ? recharges.map((x) => `<div class="item"><div class="grow"><b>${esc(x.operator)}</b> · <span class="mono">${esc(x.phone)}</span><br><small>${esc(x.printedAt)} · ${esc(x.statusLabel)}</small></div>
        <div class="right"><b>${money(x.amount)}</b><br><button class="btn gray sm" data-act="rc-print" data-id="${x.id}">Imprimir</button></div></div>`).join('') : '<p>Todavía no hay recargas hoy.</p>'}</div>`;
    RC.today = recharges;
  } catch (e) { failed(e, 'reload'); }
}
async function rechargeSell(btn) {
  const phone = ($('#rc-phone').value || '').replace(/\D/g, '');
  const amount = Number($('#rc-amt').value);
  if (!RC.op) return toast('Seleccione la compañía', 'bad');
  if (!/^(809|829|849)\d{7}$/.test(phone)) return toast('Teléfono inválido', 'bad');
  if (!(amount > 0)) return toast('Escriba el monto', 'bad');
  const op = RC.ops.find((o) => o.id === RC.op);
  if (!(await confirmModal('Confirmar recarga', `${op.name} · ${phone.replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3')} · RD$ ${money(amount)}`, 'Recargar'))) return;
  if (!RC.clientRef) RC.clientRef = uuid();
  busy(btn, true, 'Procesando…');
  try {
    const { recharge } = await post('/api/pos/recharges', { operatorId: RC.op, phone, amount, clientRef: RC.clientRef });
    RC.clientRef = null;
    toast(`Recarga ${recharge.statusLabel.toLowerCase()}`, 'ok');
    await printRecharge(recharge);
    viewRecharges();
  } catch (e) {
    if (e.status !== 0) RC.clientRef = null; // si fue la red, el reintento no duplica la recarga
    toast(e.message, 'bad');
    busy(btn, false);
  }
}
async function printRecharge(rc) {
  try {
    const s = printerSettings();
    await printLines(rechargeReceipt(rc, S.boot, WIDTH[s.type]), s);
  } catch (e) { toast(`No se pudo imprimir: ${e.message || e}`, 'bad'); }
}

// =====================================================================  AJUSTES
function viewSettings() {
  const p = S.cfg.printer;
  const eff = printerSettings().type;
  const bt = eff !== 'sunmi';
  view().innerHTML = `
    <div class="card"><h3>Impresora</h3>
      <label class="f">Tipo</label>
      <select id="pr-type" class="in">
        <option value="" ${p.type ? '' : 'selected'}>Según el administrador (${esc(PRINTER_LABELS[S.boot.terminal.printerType])})</option>
        ${Object.entries(PRINTER_LABELS).map(([k, v]) => `<option value="${k}" ${p.type === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}
      </select>
      ${bt ? `<label class="f">Impresora Bluetooth</label>
        <div class="row"><div class="grow"><b>${esc(p.name || (p.address ? p.address : 'Ninguna seleccionada'))}</b></div>
        <button class="btn sm" data-act="bt-scan">Buscar</button></div>
        <div class="note">Empareje primero la impresora en los ajustes Bluetooth del teléfono si no aparece.</div>` : ''}
      <button class="btn gray block" data-act="test-print" style="margin-top:12px">Prueba de impresión</button>
    </div>
    <div class="card"><h3>Terminal</h3>
      <div class="muted" style="font-size:13px;line-height:1.6">
        Servidor: <span class="mono">${esc(S.cfg.serverUrl)}</span><br>
        Terminal: ${esc(S.boot.terminal.name)} (${esc(S.boot.terminal.cashier)})<br>
        ID del dispositivo: <span class="mono">${esc(S.deviceId)}</span><br>
        Versión ${VERSION}</div>
      <button class="btn red block" data-act="logout" style="margin-top:12px">Cerrar sesión</button>
    </div>`;
  $('#pr-type').addEventListener('change', async (e) => {
    S.cfg.printer.type = e.target.value;
    await saveCfg();
    viewSettings();
  });
}

async function testPrint(btn) {
  busy(btn, true, 'Imprimiendo…');
  try {
    const s = printerSettings();
    await printLines(testReceipt(PRINTER_LABELS[s.type], WIDTH[s.type]), s);
    toast('Prueba enviada', 'ok');
  } catch (e) { toast(`No se pudo imprimir: ${e.message || e}`, 'bad'); }
  busy(btn, false);
}

async function btScan() {
  let devices = [];
  const paint = () => {
    const box = $('#bt-list');
    if (!box) return;
    box.innerHTML = devices.length ? devices.map((d) => `
      <div class="item"><div class="grow"><b>${esc(d.name || 'Sin nombre')}</b><div class="muted mono" style="font-size:11px">${esc(d.address)}</div></div>
      <button class="btn sm" data-act="bt-pick" data-addr="${esc(d.address)}" data-name="${esc(d.name || '')}">Usar</button></div>`).join('')
      : '<div class="empty">Buscando impresoras…</div>';
  };
  openModal(`<h2>Impresoras Bluetooth</h2><div class="list" id="bt-list"></div>
    <button class="btn gray block" data-act="close-modal" style="margin-top:10px">Cerrar</button>`);
  paint();
  try {
    await scanBluetooth((d) => { devices = d; paint(); });
    if (!devices.length && $('#bt-list')) $('#bt-list').innerHTML = '<div class="empty">No se encontró ninguna. Verifique que esté encendida y emparejada.</div>';
  } catch (e) {
    if ($('#bt-list')) $('#bt-list').innerHTML = `<div class="empty">${esc(e.message || 'No se pudo buscar. Acepte los permisos de Bluetooth.')}</div>`;
  }
}

async function btPick(addr, name, btn) {
  busy(btn, true, 'Conectando…');
  try {
    const dev = await connectBluetooth(addr);
    S.cfg.printer.address = addr;
    S.cfg.printer.name = dev.name || name;
    await saveCfg();
    closeModal();
    toast('Impresora conectada', 'ok');
    viewSettings();
  } catch (e) { toast(e.message || 'No se pudo conectar', 'bad'); busy(btn, false); }
}

// =====================================================================  COBRADOR
async function viewBancas() {
  loading();
  try {
    const { date, bancas } = await get('/api/collector/bancas');
    view().innerHTML = `<div class="muted" style="margin:0 2px 8px">Resultado de ayer y cobros de hoy (${esc(date)})</div>` +
      (bancas.length ? bancas.map((b) => `
      <div class="card"><div class="row"><div class="grow"><b>${esc(b.code)} · ${esc(b.name)}</b></div>
        <span class="tag ${b.yesterday.net > 0 ? 'ok' : 'warn'}">Neto ${money(b.yesterday.net)}</span></div>
        <table class="t" style="margin-top:6px"><tbody>
          <tr><td>Ventas ayer</td><td class="right">${money(b.yesterday.sales)}</td></tr>
          <tr><td>Premios</td><td class="right">${money(b.yesterday.prizes)}</td></tr>
          <tr><td>Gastos aprobados</td><td class="right">${money(b.yesterday.expenses)}</td></tr>
          <tr><td>Cobrado hoy</td><td class="right"><b>${money(b.collectedToday)}</b></td></tr>
        </tbody></table>
        <div class="row" style="margin-top:8px">
          <button class="btn green grow sm" data-act="move" data-id="${b.id}" data-name="${esc(b.code + ' · ' + b.name)}" data-kind="cobro">Cobro</button>
          <button class="btn grow sm" data-act="move" data-id="${b.id}" data-name="${esc(b.code + ' · ' + b.name)}" data-kind="entrega">Entrega</button>
          <button class="btn gray grow sm" data-act="move" data-id="${b.id}" data-name="${esc(b.code + ' · ' + b.name)}" data-kind="gasto">Gasto</button>
        </div></div>`).join('') : '<div class="empty">No tiene bancas asignadas a su ruta</div>');
  } catch (e) { failed(e, 'reload'); }
}

function moveModal(id, name, kind) {
  openModal(`
    <h2>${esc(name || 'Gasto general')}</h2>
    <label class="f">Tipo</label>
    <select id="mv-kind" class="in">
      ${[['cobro', 'Cobro (recibo dinero de la banca)'], ['entrega', 'Entrega (pago/entrega a la banca)'], ['gasto', 'Gasto (requiere aprobación)']]
    .filter(([k]) => id || k === 'gasto').map(([k, v]) => `<option value="${k}" ${k === kind ? 'selected' : ''}>${v}</option>`).join('')}
    </select>
    <label class="f">Monto (RD$)</label>
    <input id="mv-amt" class="in big" inputmode="decimal" placeholder="0.00">
    <label class="f">Nota (opcional)</label>
    <input id="mv-note" class="in" maxlength="300">
    <div class="row" style="margin-top:14px">
      <button class="btn gray grow" data-act="close-modal">Cancelar</button>
      <button class="btn green grow" data-act="save-move" data-id="${id || ''}">Guardar</button>
    </div>`);
  $('#mv-amt').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/[^\d.,]/g, ''); });
}

async function saveMove(bancaId, btn) {
  const amount = Math.round(Number(String($('#mv-amt').value).replace(',', '.')) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) return toast('Ingrese un monto válido', 'bad');
  busy(btn, true, 'Guardando…');
  try {
    const r = await post('/api/collector/moves', {
      action: $('#mv-kind').value, amount, note: $('#mv-note').value.trim() || undefined,
      bancaId: bancaId ? Number(bancaId) : undefined,
    });
    closeModal();
    toast(r.status === 'pending' ? 'Gasto enviado para aprobación' : 'Movimiento registrado', 'ok');
    if (S.tab === 'bancas') viewBancas(); else viewMoves();
  } catch (e) { toast(e.message, 'bad'); busy(btn, false); }
}

async function viewMoves() {
  loading();
  try {
    const { moves } = await get('/api/collector/moves');
    const st = { approved: ['ok', 'Aprobado'], pending: ['warn', 'Pendiente'], rejected: ['bad', 'Rechazado'] };
    view().innerHTML = `<button class="btn block" data-act="move" data-id="" data-name="" data-kind="gasto" style="margin-bottom:12px">Registrar gasto general</button>
      <div class="card"><h3>Mis movimientos</h3>${moves.length ? `<div class="list">${moves.map((m) => `
        <div class="item"><div class="grow"><b>${{ cobro: 'Cobro', entrega: 'Entrega', gasto: 'Gasto' }[m.action]}</b> ${m.bancaCode ? `· ${esc(m.bancaCode)}` : ''}
          <div class="muted" style="font-size:12px">${esc(m.when)}${m.note ? ` · ${esc(m.note)}` : ''}</div></div>
          <div class="right"><b>${money(m.amount)}</b><br><span class="tag ${st[m.status][0]}">${st[m.status][1]}</span></div></div>`).join('')}</div>`
      : '<div class="empty">Sin movimientos</div>'}</div>`;
  } catch (e) { failed(e, 'reload'); }
}

// =====================================================================  eventos
const actions = {
  mode: (el) => { S.mode = el.dataset.v; showLogin(); },
  login: (el) => doLogin(el),
  retry: () => enterSession(),
  logout: () => logout(),
  tab: (el) => setTab(el.dataset.v),
  reload: () => renderTab(),
  chip: (el) => {
    const id = el.dataset.id;
    if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id);
    S.chipSig = ''; updateChips();
  },
  'sel-all': () => { S.boot.lotteries.filter(isOpen).forEach((l) => S.sel.add(l.id)); S.chipSig = ''; updateChips(); },
  'sel-none': () => { S.sel.clear(); S.chipSig = ''; updateChips(); },
  quick: (el) => { $('#amt').value = el.dataset.v; },
  add: () => addPlay(),
  rm: (el) => { S.cart.splice(Number(el.dataset.i), 1); S.clientRef = null; updateCart(); },
  clear: () => { S.cart = []; S.clientRef = null; updateCart(); },
  sell: (el) => sell(el),
  search: async () => {
    const s = $('#srch').value.trim();
    if (s) showTicket(s);
  },
  'open-ticket': (el) => showTicket(el.dataset.serial),
  reprint: async (el) => {
    try {
      const { ticket } = await get(`/api/pos/tickets/${encodeURIComponent(el.dataset.serial)}`);
      await printTicket(ticket, true);
    } catch (e) { toast(e.message, 'bad'); }
  },
  void: (el) => { closeModal(); ticketAction('void', el.dataset.serial); },
  pay: (el) => { closeModal(); ticketAction('pay', el.dataset.serial, el.dataset.amt); },
  'print-summary': async (el) => {
    if (!lastSummary) return;
    busy(el, true, 'Imprimiendo…');
    try {
      const s = printerSettings();
      await printLines(summaryReceipt(lastSummary, S.boot, WIDTH[s.type]), s);
    } catch (e) { toast(`No se pudo imprimir: ${e.message || e}`, 'bad'); }
    busy(el, false);
  },
  'test-print': (el) => testPrint(el),
  'bt-scan': () => btScan(),
  'bt-pick': (el) => btPick(el.dataset.addr, el.dataset.name, el),
  'close-modal': () => closeModal(),
  'rc-op': (el) => { RC.op = Number(el.dataset.id); RC.clientRef = null; viewRecharges(); },
  'rc-quick': (el) => { $('#rc-amt').value = el.dataset.v; },
  'rc-sell': (el) => rechargeSell(el),
  'rc-print': (el) => { const x = (RC.today || []).find((r) => r.id === Number(el.dataset.id)); if (x) printRecharge(x); },
  move: (el) => moveModal(el.dataset.id, el.dataset.name, el.dataset.kind),
  'save-move': (el) => saveMove(el.dataset.id, el),
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.act];
  if (fn) fn(el, e);
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (S.screen === 'login') actions.login($('#lg-go'));
  else if (S.screen === 'pos' && S.tab === 'sell' && e.target.id === 'amt') addPlay();
});

init().catch((e) => {
  app().innerHTML = `<div class="login"><div class="err">Error al iniciar: ${esc(e.message || e)}</div></div>`;
});
