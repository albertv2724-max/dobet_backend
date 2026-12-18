import './polyfills.js';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import {
  $, esc, money, uuid, toast, openModal, closeModal, confirmModal, busy, drParts, fmt12,
} from './util.js';
import {
  getPref, setPref, delPref, getDeviceId, configureApi, get, post,
} from './api.js';
import {
  WIDTH, PRINTER_LABELS, ticketReceipt, summaryReceipt, moveReceipt, cuadreReceipt, SUMMARY_SECTIONS, SUMMARY_DEFAULT, testReceipt, rechargeReceipt, printLines, scanBluetooth, connectBluetooth, SUNMI_INNER,
} from './printer.js';

// La pone build.mjs con el número de la APK que arma GitHub (ej. 1.0.50)
import { App as CapApp } from '@capacitor/app';

const VERSION = __APP_VERSION__;
const WEBVIEW = (navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] || '?';
const TYPE_LABEL = { quiniela: 'Quiniela', pale: 'Palé', tripleta: 'Tripleta', super_pale: 'Super Palé' };
const showNumber = (n) => n.match(/../g).join('-');

// Dirección del servidor fija dentro de la app: nadie la puede cambiar desde el teléfono.
const MAX_PLAYS = 5000; // jugadas por ticket (debe coincidir con el servidor)
const SERVER_URL = 'https://api.dobetx.com';
const SERVER_URL_BACKUP = 'https://dobet-api.onrender.com'; // respaldo mientras el dominio propio esté nuevo

const S = {
  cfg: { serverUrl: SERVER_URL, lastUser: '', printer: { type: '', address: '', name: '' } },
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
  S.cfg.serverUrl = SERVER_URL; // aunque una versión vieja haya guardado otra dirección
  S.cfg.printer = { type: '', address: '', name: '', ...(S.cfg.printer || {}) };
  S.deviceId = await getDeviceId();
  configureApi({ url: S.cfg.serverUrl, authLost });

  if (!navigator.onLine) { window.__booted = true; noInternet(); return; }
  if (await checkUpdate()) { window.__booted = true; return; }

  const session = await getPref('session');
  if (session?.token && session.mode === 'pos') {
    S.mode = 'pos';
    configureApi({ tok: session.token });
    await enterSession();
  } else {
    showLogin();
  }
  window.__booted = true;
  setInterval(tick, 1000);
  setInterval(heartbeat, 60000);
}

// =====================================================================  sin internet: avisar y cerrar
let closing = false;
/** Pantalla "No tienes conexión a internet" y la app se cierra sola a los 5 segundos. */
function noInternet() {
  if (closing) return;
  closing = true;
  S.screen = 'nonet';
  closeModal();
  // se cierra la sesión: al volver a abrir hay que entrar con usuario y clave
  delPref('session').catch(() => {});
  configureApi({ tok: '' });
  S.boot = null;
  let n = 5;
  const paint = () => {
    app().innerHTML = `
      <div class="login center">
        <div class="logo"><div class="brand">DO<b>bet</b></div><div class="bars"></div></div>
        <div class="card">
          <div class="nonet-ico">!</div>
          <h3>No tienes conexión a internet</h3>
          <p>La aplicación se cerrará en <b>${n}</b> segundo${n === 1 ? '' : 's'}.</p>
          <p class="muted">Conecte el Wi-Fi o los datos, vuelva a abrir DObet y entre con su usuario y clave.</p>
        </div>
      </div>`;
  };
  paint();
  const t = setInterval(async () => {
    n -= 1;
    if (n > 0) { paint(); return; }
    clearInterval(t);
    try { await CapApp.exitApp(); } catch { /* fuera de Android: se queda el aviso */ }
  }, 1000);
}
// si se va la red mientras se usa y no vuelve en 10 segundos, se avisa y se cierra
window.addEventListener('offline', () => {
  setTimeout(() => { if (!navigator.onLine) noInternet(); }, 10000);
});
/** Error de red (no de lentitud): si el teléfono dice que no hay red, se cierra. */
function netLost(e) {
  if (e && e.status === 0 && !e.timeout && !navigator.onLine) { noInternet(); return true; }
  // Wi-Fi conectado pero sin internet: el teléfono dice "en línea". Se vuelve a probar en 10 s;
  // si el servidor tampoco responde, se cierra (dos fallas seguidas).
  if (e && e.status === 0) { netFails += 1; if (netFails >= 2) { noInternet(); return true; } setTimeout(heartbeat, 10000); }
  return false;
}

// =====================================================================  actualización obligatoria
/** Pregunta al servidor si esta versión todavía se puede usar. Si el servidor no responde, se sigue normal. */
async function checkUpdate() {
  try {
    const r = await get(`/api/pos/app/check?v=${encodeURIComponent(VERSION)}`, { auth: false, timeout: 6000 });
    if (r && r.required) { showForceUpdate(r); return true; }
  } catch { /* sin conexión o servidor viejo: no se bloquea */ }
  return false;
}
let forceUrl = '';
function showForceUpdate(r) {
  S.screen = 'update';
  forceUrl = r.url;
  app().innerHTML = `
    <div class="login center">
      <div class="logo"><div class="brand">DO<b>bet</b></div><div class="bars"></div></div>
      <div class="card">
        <h3>Actualización obligatoria</h3>
        <p>Esta versión (${esc(VERSION)}) ya no se puede usar. Descargue la versión ${esc(r.minVersion)} o más nueva para seguir vendiendo.</p>
        <button class="btn block" data-act="fu-download">⬇ Descargar actualización</button>
        <button class="btn gray block" data-act="fu-retry" style="margin-top:8px">Ya la instalé, reintentar</button>
      </div>
      <div class="note center">Versión ${esc(VERSION)} · Chrome ${esc(WEBVIEW)}</div>
    </div>`;
}

async function authLost(msg) {
  await delPref('session');
  configureApi({ tok: '' });
  S.boot = null;
  showLogin(msg);
}

async function enterSession() {
  try {
    await loadBoot();
    S.screen = 'pos'; S.tab = 'sell';
    render();
  } catch (e) {
    if (netLost(e)) return;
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
  S.mode = 'pos';
  app().innerHTML = `
    <div class="login">
      <div class="login-top"><button class="gear" data-act="gear" aria-label="Configuración">⚙</button></div>
      <div class="logo"><div class="brand">DO<b>bet</b></div><div class="bars"></div></div>
      <div class="card">
        <h3>Entrar</h3>
        <label class="f">Usuario</label>
        <input id="lg-user" class="in" autocapitalize="off" autocomplete="off" value="${esc(S.cfg.lastUser)}">
        <label class="f">Clave</label>
        <input id="lg-pass" class="in" type="password" autocomplete="off">
        <div id="lg-err" class="err ${errMsg ? '' : 'hidden'}">${esc(errMsg)}</div>
        <button class="btn block" id="lg-go" data-act="login" style="margin-top:14px">Entrar</button>
      </div>
      <div class="note center">Versión ${VERSION} · Chrome ${WEBVIEW}</div>
    </div>`;
}

// =====================================================================  menú ⚙ (impresora, descargar, código de validación)
function gearMenu() {
  openModal(`<h2>Configuración</h2>
    <button class="btn block" data-act="g-printer">🖨 Impresora</button>
    <button class="btn block" data-act="g-download" style="margin-top:8px">⬇ Descargar actualización</button>
    <button class="btn block" data-act="g-code" style="margin-top:8px">🔑 Código de validación</button>
    <button class="btn gray block" data-act="close-modal" style="margin-top:14px">Cerrar</button>
    <div class="note center" style="margin-top:8px">Versión ${VERSION} · Chrome ${WEBVIEW}</div>`);
}

/** Parte del modal/ajustes según el tipo de impresora elegido. */
function printerPart(eff, p) {
  if (eff === 'sunmi_bt') return `<div class="note">Usa la impresora interna del equipo por Bluetooth (InnerPrinter). No hay que enlazar nada: solo tenga el Bluetooth encendido.</div>`;
  if (eff === 'sunmi') return `<div class="note">Si la prueba no imprime, elija "Sunmi integrada (Bluetooth)".</div>`;
  return `<label class="f">Impresora Bluetooth</label>
      <div class="row"><div class="grow"><b>${esc(p.name || p.address || 'Ninguna enlazada')}</b></div>
      <button class="btn sm" data-act="bt-scan">Buscar</button></div>
      <div class="note">Si no aparece, empareje primero la impresora en el Bluetooth del teléfono.</div>`;
}

function printerModal() {
  const p = S.cfg.printer;
  const eff = printerSettings().type;
  const adminType = S.boot?.terminal?.printerType;
  openModal(`<h2>Impresora</h2>
    <label class="f">Tipo</label>
    <select id="pm-type" class="in">
      ${adminType ? `<option value="" ${p.type ? '' : 'selected'}>Según el administrador (${esc(PRINTER_LABELS[adminType])})</option>` : ''}
      ${Object.entries(PRINTER_LABELS).map(([k, v]) => `<option value="${k}" ${(p.type || (!adminType && eff)) === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}
    </select>
    ${printerPart(eff, p)}
    <button class="btn gray block" data-act="test-print" style="margin-top:12px">Prueba de impresión</button>
    <button class="btn gray block" data-act="close-modal" style="margin-top:8px">Cerrar</button>`, () => {
    $('#pm-type').addEventListener('change', async (e) => {
      S.cfg.printer.type = e.target.value;
      await saveCfg();
      printerModal();
    });
  });
}

function downloadModal() {
  openModal(`<h2>Actualizar</h2>
    <p>Indique el código de actualización que le dio la oficina.</p>
    <input id="dl-code" class="in mono" autocomplete="off" autocapitalize="characters">
    <div id="dl-err" class="err hidden"></div>
    <div class="row" style="margin-top:12px;gap:8px">
      <button class="btn gray grow" data-act="close-modal">Cancelar</button>
      <button class="btn grow" data-act="dl-go">OK</button></div>`, () => $('#dl-code').focus());
}
async function downloadGo(btn) {
  const err = $('#dl-err');
  const code = ($('#dl-code').value || '').trim();
  if (!code) { err.textContent = 'Escriba el código'; err.classList.remove('hidden'); return; }
  busy(btn, true, 'Verificando…');
  try {
    configureApi({ url: SERVER_URL, fallback: SERVER_URL_BACKUP });
    const { url, version } = await post('/api/pos/app/update', { code }, { auth: false });
    closeModal();
    toast(version ? `Descargando la versión ${version}…` : 'Descargando la versión disponible…', 'ok');
    // se abre en el navegador del teléfono; al terminar, toque el archivo para instalarlo
    window.open(url, '_system') || (window.location.href = url);
  } catch (e) {
    err.textContent = e.message; err.classList.remove('hidden');
    busy(btn, false);
  }
}

// El Código de Validación sale del ID del teléfono (igual que lo calcula el servidor).
async function myDeviceCode() {
  const data = new TextEncoder().encode(`dobet-dispositivo:${S.deviceId}`);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  const A = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  let s = '';
  for (let i = 0; i < 8; i++) s += A[h[i] % A.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
async function codeModal() {
  const code = await myDeviceCode();
  openModal(`<h2>Código de validación</h2>
    <p>Envíe este código a la oficina. Hasta que lo autoricen, este teléfono no puede entrar como terminal.</p>
    <div class="vcode mono">${esc(code)}</div>
    <button class="btn block" data-act="copy-code" data-code="${esc(code)}">Copiar código</button>
    <button class="btn gray block" data-act="close-modal" style="margin-top:8px">Cerrar</button>`);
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
  try {
    const user = $('#lg-user').value.trim();
    const pass = $('#lg-pass').value;
    if (!user || !pass) throw new Error('Ingrese usuario y clave');
    busy(btn, true, 'Entrando…');
    configureApi({ url: SERVER_URL, fallback: SERVER_URL_BACKUP, tok: '' });
    const res = await post('/api/pos/login', { cashier: user, password: pass, deviceId: S.deviceId }, { auth: false });
    S.cfg.lastUser = user;
    await saveCfg();
    await setPref('session', { mode: 'pos', token: res.token });
    configureApi({ tok: res.token });
    S.cart = []; S.sel = new Set(); S.clientRef = null;
    await enterSession();
  } catch (e) {
    if (netLost(e)) return;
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
    ['sell', '🎟', 'Vender'],
    // Recargas va donde estaba Tickets (Tickets pasó al Menú); solo aparece si el consorcio las tiene activadas
    ...(S.boot?.recharges ? [['recharges', '📱', 'Recargas']] : []),
    ['results', '🎯', 'Resultados'], ['summary', '📊', 'Resumen'], ['menu', '☰', 'Menú'],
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
      <div class="right">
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
    sell: viewSell, tickets: viewTickets, results: viewResults, summary: viewSummary, settings: viewSettings, menu: viewMenu, recharges: viewRecharges,
  }[S.tab];
  // en Vender el teclado llena la pantalla (antes con :has(), que no existe en Android viejo)
  const v = view(); if (v) v.classList.toggle('view-sell', S.tab === 'sell');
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

let netFails = 0; // dos pings seguidos sin red (cada 60 s) = sin internet
async function heartbeat() {
  if (S.screen !== 'pos') return;
  try {
    const r = await post('/api/pos/ping');
    S.offset = new Date(r.serverTime).getTime() - Date.now();
    S.online = true;
  } catch (e) {
    if (e.status === 0) S.online = false;
    if (e.status === 0 && !e.timeout) { netFails += 1; if (netFails >= 2) { noInternet(); return; } }
  }
  if (S.online) netFails = 0;
  const net = $('#net');
  if (net) { net.className = `dot ${S.online ? '' : 'off'}`; net.parentElement.lastChild.textContent = S.online ? 'En línea' : 'Sin red'; }
}

// =====================================================================  VENDER
function isOpen(l) {
  const p = drParts(nowMs());
  return l.open && `${p.hh}:${p.mm}` < l.closeTime;
}

// =====================================================================  VENTA con teclado propio
// El teclado del celular no aparece: los números se marcan en el teclado de la app.
//  JU jugadas · GP generar palés · GT generar tripletas · SP super palé · L loterías
//  RP reimprimir el último · CT copiar ticket · 🖨 vender e imprimir · E Enter
const KP = { f: 'num', num: '', amt: '', mode: null, gen: null, edit: null };
const TYPE_BY_LEN = { 2: 'quiniela', 4: 'pale', 6: 'tripleta' };

function viewSell() {
  KP.mode = null; KP.gen = null; KP.edit = null;
  view().innerHTML = `
    <div class="sell">
      <div class="card sell-top">
        <div class="chips row-scroll" id="chips"></div>
        <div class="fields">
          <button class="fbox" id="fb-num" data-act="kp-field" data-f="num"><span>Número</span><b class="mono" id="kp-num"></b><small id="kp-type"></small></button>
          <button class="fbox" id="fb-amt" data-act="kp-field" data-f="amt"><span>Monto</span><b id="kp-amt"></b></button>
        </div>
        <div class="sumline"><span id="kp-count">0 jugadas</span><b id="kp-total">Total: 0.00</b></div>
      </div>
      <div id="kp-panel"></div>
      <div class="keypad">
        <button class="key blue" data-act="kp-ju">JU</button><button class="key blue" data-act="kp-gp">GP</button>
        <button class="key blue" data-act="kp-gt">GT</button><button class="key blue" data-act="kp-sp">SP</button>
        ${[7, 8, 9].map((d) => `<button class="key" data-act="kp-d" data-d="${d}">${d}</button>`).join('')}<button class="key line" data-act="kp-l">L</button>
        ${[4, 5, 6].map((d) => `<button class="key" data-act="kp-d" data-d="${d}">${d}</button>`).join('')}<button class="key line" data-act="kp-rp">RP</button>
        ${[1, 2, 3].map((d) => `<button class="key" data-act="kp-d" data-d="${d}">${d}</button>`).join('')}<button class="key red" data-act="kp-del" aria-label="Borrar">⌫</button>
        <button class="key" data-act="kp-d" data-d="0">0</button><button class="key line" data-act="kp-ct">CT</button>
        <button class="key blue" data-act="sell" id="sell-btn" aria-label="Vender e imprimir">🖨</button><button class="key red" data-act="kp-e">E</button>
      </div>
    </div>`;
  updateChips();
  kpRender();
}

function kpRender() {
  if (!$('#kp-num')) return;
  const n = KP.num.length;
  $('#kp-num').textContent = KP.num ? showNumber(KP.num.padEnd(n + (n % 2), '_')) : '';
  $('#kp-type').textContent = n === 0 ? '' : S.sp ? (n === 4 ? TYPE_LABEL.super_pale : 'solo palé') : TYPE_BY_LEN[n] ? TYPE_LABEL[TYPE_BY_LEN[n]] : 'incompleto';
  const spKey = document.querySelector('[data-act="kp-sp"].key');
  if (spKey) { spKey.classList.toggle('red', !!S.sp); spKey.classList.toggle('blue', !S.sp); }
  $('#kp-amt').textContent = KP.amt || '0';
  $('#kp-amt').classList.toggle('ph', !KP.amt);
  $('#fb-num').classList.toggle('on', !KP.mode && KP.f === 'num');
  $('#fb-amt').classList.toggle('on', !KP.mode && KP.f === 'amt');
  const nG = cartGroups().length;
  $('#kp-count').textContent = `${nG} jugada${nG === 1 ? '' : 's'}`;
  $('#kp-total').textContent = `Total: ${money(cartTotal())}`;
  kpPanel();
}
// compatibilidad: otras partes llaman updateCart()
function updateCart() { kpRender(); }

function cartTotal() { return Math.round(S.cart.reduce((s, p) => s + p.amount, 0) * 100) / 100; }

function updateChips() {
  const box = $('#chips');
  if (!box || !S.boot) return;
  const lots = S.boot.lotteries;
  if (S.sp && S.sp.some((id) => { const l = lots.find((x) => x.id === id); return !l || !isOpen(l); })) {
    S.sp = null; toast('Super Palé: una de las loterías cerró', 'bad'); kpRender();
  }
  const sig = (S.sp ? `sp:${S.sp.join('+')}|` : '') + lots.map((l) => `${l.id}:${isOpen(l) ? 1 : 0}:${S.sel.has(l.id) ? 1 : 0}`).join('|');
  if (sig === S.chipSig) return;
  S.chipSig = sig;
  for (const l of lots) {
    if (isOpen(l) || !S.sel.has(l.id)) continue;
    S.sel.delete(l.id);
    if (S.cart.some((p) => p.lotteryId === l.id || p.lottery2Id === l.id)) toast(`Lotería cerrada: ${l.name}. Quite sus jugadas del ticket`, 'bad');
  }
  if (S.sp) {
    const names = lotNames();
    box.innerHTML = `<button class="sp-band" data-act="kp-sp"><b>SUPER PALÉ</b> ${esc(names[S.sp[0]])} + ${esc(names[S.sp[1]])}</button>`;
    return;
  }
  const open = lots.filter(isOpen);
  box.innerHTML = open.length ? open.map((l) => `<button class="chip pill ${S.sel.has(l.id) ? 'on' : ''}" data-act="chip" data-id="${esc(l.id)}">${esc(l.name)}</button>`).join('')
    : '<span class="muted">No hay loterías abiertas</span>';
  if (S.lotModal && document.querySelector('#modal .sheet, .sheet')) lotteryModal(); else S.lotModal = false;
}

// ---- panel entre el total y el teclado: JU (lista) o GP/GT (generar)
function lotNames() { return Object.fromEntries(S.boot.lotteries.map((l) => [l.id, l.name])); }
function kpPanel() {
  const box = $('#kp-panel');
  if (!box) return;
  if (KP.mode === 'gen') {
    const g = KP.gen; const lots = S.sel.size || 0;
    const amt = Number(g.amt || 0);
    box.innerHTML = `<div class="card"><h3>${g.type === 'pale' ? 'Generar palé (GP)' : 'Generar tripleta (GT)'}</h3>
      <div class="muted">Se van a generar:</div>
      <div class="combo">${g.combos.map((c) => `<span class="mono">${esc(showNumber(c))}</span>`).join('')}</div>
      <div class="fbox on wide"><span>Monto por ${g.type === 'pale' ? 'palé' : 'tripleta'}</span><b>${esc(g.amt || '0')}</b></div>
      <div class="muted">Total: ${g.combos.length} × ${amt}${lots > 1 ? ` × ${lots} loterías` : ''} = ${money(g.combos.length * amt * Math.max(lots, 1))}</div>
      <div class="row" style="margin-top:10px;gap:8px">
        <button class="btn outline-red grow" data-act="kp-cancel">Cancelar</button>
        <button class="btn grow" data-act="kp-e">Generar</button></div></div>`;
    return;
  }
  if (KP.mode === 'ju') {
    const ab = lotAbbr();
    box.innerHTML = `<div class="card"><h3>Jugadas (JU)</h3>${S.cart.length ? `<div class="list">${cartGroups().map((g, i) => {
      const p = g.plays[0];
      const ed = KP.edit && KP.edit.i === i;
      return `<div class="item ${ed ? 'editing' : ''}"><div class="grow">
          <b class="mono" ${ed ? 'data-act="kp-edit-f" data-f="number"' : ''}>${esc(showNumber(ed && KP.edit.f === 'number' ? KP.edit.v : p.number))}</b>
          <div class="muted" style="font-size:12px" ${ed ? 'data-act="kp-edit-f" data-f="amount"' : ''}>${TYPE_LABEL[p.type]} · ${esc(p.lottery2Id ? `${ab(p.lotteryId)} + ${ab(p.lottery2Id)}` : g.lots.map(ab).join(' - '))} · ${ed ? `editando ${KP.edit.f === 'number' ? 'número' : 'monto'}: <b>${esc(KP.edit.v || '0')}</b>` : money(p.amount)}</div></div>
        ${ed ? `<button class="ib blue" data-act="kp-e" aria-label="Guardar">✓</button><button class="ib red-line" data-act="kp-edit-x" aria-label="Cancelar">✕</button>`
          : `<button class="ib blue-line" data-act="kp-edit" data-i="${i}" aria-label="Modificar">✎</button><button class="ib red-line" data-act="rm" data-i="${i}" aria-label="Eliminar">🗑</button>`}</div>`;
    }).join('')}</div><div class="total"><span>Total</span><span>${money(cartTotal())}</span></div>
      ${KP.edit ? '<div class="note">Toque el número o el monto para cambiar qué edita. Use el teclado y presione E.</div>' : ''}`
      : '<div class="empty">Aún no hay jugadas</div>'}
      <button class="btn gray block" data-act="kp-ju" style="margin-top:8px">Cerrar jugadas</button></div>`;
    return;
  }
  box.innerHTML = '';
}

// ---- teclado
function kpDigit(d) {
  if (KP.mode === 'gen') { if (KP.gen.amt.length < 6) KP.gen.amt = (KP.gen.amt === '0' ? '' : KP.gen.amt) + d; return kpRender(); }
  if (KP.edit) {
    const max = KP.edit.f === 'number' ? 6 : 6;
    if (KP.edit.v.length < max) KP.edit.v += d;
    return kpRender();
  }
  if (KP.f === 'num') { if (KP.num.length < 6) KP.num += d; } else if (KP.amt.length < 6) KP.amt = (KP.amt === '0' ? '' : KP.amt) + d;
  kpRender();
}
function kpDel() {
  if (KP.mode === 'gen') KP.gen.amt = KP.gen.amt.slice(0, -1);
  else if (KP.edit) KP.edit.v = KP.edit.v.slice(0, -1);
  else if (KP.f === 'amt' && KP.amt) KP.amt = KP.amt.slice(0, -1);
  else if (KP.f === 'amt') KP.f = 'num';
  else KP.num = KP.num.slice(0, -1);
  kpRender();
}
function kpEnter() {
  if (KP.mode === 'gen') return genConfirm();
  if (KP.edit) return editConfirm();
  if (KP.f === 'num') {
    if (!TYPE_BY_LEN[KP.num.length]) return toast('El número debe tener 2, 4 o 6 dígitos', 'bad');
    KP.f = 'amt';
    return kpRender();
  }
  addPlay();
}

function validPlay(number, amount) {
  if (!TYPE_BY_LEN[number.length]) return 'El número debe tener 2, 4 o 6 dígitos';
  const parts = number.match(/../g);
  if (new Set(parts).size !== parts.length) return 'No se pueden repetir números dentro de la jugada';
  if (!Number.isFinite(amount) || amount < 1) return 'Ingrese un monto válido (mínimo 1)';
  const max = S.boot.banca.maxPlay;
  if (max > 0 && amount > max) return `El monto máximo por jugada es ${money(max)}`;
  return null;
}
// Por defecto no se aceptan jugadas repetidas (se permiten con el parámetro de la terminal): el mismo número no puede ir dos veces en la misma lotería (ni el mismo Super Palé).
const playKey = (p) => `${p.lotteryId}|${p.lottery2Id || ''}|${p.number}`;
function repeated(candidates, ignore = null) {
  if (S.boot?.terminal?.allowDup) return null; // Parámetros de la terminal: Permitir Jugadas Duplicadas = Si
  const have = new Set(S.cart.filter((c) => c !== ignore && !(ignore && ignore.includes && ignore.includes(c))).map(playKey));
  for (const c of candidates) { if (have.has(playKey(c))) return c; have.add(playKey(c)); }
  return null;
}
function pushPlays(list) {
  if (S.sp) {
    if (list.some(({ number }) => number.length !== 4)) { toast('Super Palé: solo palés (4 dígitos). Quite el SP para vender quinielas o tripletas', 'bad'); return false; }
    if (S.cart.length + list.length > MAX_PLAYS) { toast(`Máximo ${MAX_PLAYS} jugadas por ticket`, 'bad'); return false; }
    const [lotteryId, lottery2Id] = S.sp;
    const added = list.map(({ number, amount }) => ({ lotteryId, lottery2Id, number, type: 'super_pale', amount }));
    const dupSp = repeated(added);
    if (dupSp) { toast(`El ${showNumber(dupSp.number)} ya está en el ticket`, 'bad'); return false; }
    S.cart.push(...added);
    S.clientRef = null;
    checkAdded(added);
    return true;
  }
  const lots = [...S.sel];
  if (!lots.length) { toast('Seleccione al menos una lotería (botón L)', 'bad'); return false; }
  if (S.cart.length + list.length * lots.length > MAX_PLAYS) { toast(`Máximo ${MAX_PLAYS} jugadas por ticket`, 'bad'); return false; }
  const added = [];
  const skip = new Set();
  for (const { number, amount } of list) {
    for (const lotteryId of lots) {
      const type = TYPE_BY_LEN[number.length];
      if (accepts(lotteryId, type)) added.push({ lotteryId, number, type, amount }); else skip.add(lotteryId);
    }
  }
  onlyNotice(skip);
  if (!added.length) return false;
  const dup = repeated(added);
  if (dup) { toast(`El ${showNumber(dup.number)} ya está en el ticket`, 'bad'); return false; }
  S.cart.push(...added);
  S.clientRef = null;
  checkAdded(added);
  return true;
}

// Al anotar, se le pregunta al servidor (sin vender) si la lotería sigue abierta y si queda tope
// para ese número. Si no: se quita lo anotado y sale el aviso ("Lotería cerrada: ..." o
// "Quiniela 67 · Nacional: 700 pesos disponibles"). Sin internet no se detiene: se revisa al vender.
async function checkAdded(added) {
  if (!added.length) return;
  try {
    await post('/api/pos/tickets/check', { plays: S.cart.map(({ lotteryId, lottery2Id, number, type, amount }) => ({ lotteryId, lottery2Id, number, type, amount })) }, { timeout: 8000 });
  } catch (e) {
    if (e.status !== 400) return;
    for (const p of added) { const i = S.cart.indexOf(p); if (i >= 0) S.cart.splice(i, 1); }
    S.clientRef = null;
    kpRender();
    toast(e.message, 'bad');
  }
}

// Las jugadas van para todas las loterías marcadas: si después se marca otra, se le ponen
// las mismas jugadas; si se desmarca (y queda otra marcada), se le quitan.
function copyToLottery(id) {
  let skip = false;
  const seen = new Set(S.cart.filter((p) => p.lotteryId === id && !p.lottery2Id).map((p) => `${p.number}|${p.amount}`));
  const added = [];
  for (const p of S.cart) {
    if (p.lottery2Id || p.lotteryId === id) continue;
    const k = `${p.number}|${p.amount}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (!accepts(id, p.type)) { skip = true; continue; }
    added.push({ lotteryId: id, number: p.number, type: p.type, amount: p.amount });
  }
  if (skip) onlyNotice(new Set([id]));
  if (!added.length) return;
  if (S.cart.length + added.length > MAX_PLAYS) return toast(`Máximo ${MAX_PLAYS} jugadas por ticket: no se copiaron a esta lotería`, 'bad');
  S.cart.push(...added);
  S.clientRef = null;
  checkAdded(added);
}
// Lotería de producto único (ej. solo palé): no se le ponen otras jugadas
const ONLY_NAME = { quiniela: 'quiniela', pale: 'palé', tripleta: 'tripleta' };
function accepts(lotteryId, type) {
  const l = S.boot.lotteries.find((x) => x.id === lotteryId);
  return !l || !l.onlyType || l.onlyType === type;
}
function onlyNotice(ids) {
  const l = S.boot.lotteries.find((x) => ids.has(x.id));
  if (l) toast(`${l.name} solo acepta ${ONLY_NAME[l.onlyType] || l.onlyType}`, 'bad');
}
function dropLottery(id) {
  if (!S.sel.size) return;
  S.cart = S.cart.filter((p) => p.lottery2Id || p.lotteryId !== id);
  S.clientRef = null;
}
function chipToggle(id) {
  const l = S.boot.lotteries.find((x) => x.id === id);
  if (l && !isOpen(l)) return toast(`Lotería cerrada: ${l.name}`, 'bad');
  if (S.sel.has(id)) { S.sel.delete(id); dropLottery(id); } else { S.sel.add(id); copyToLottery(id); }
  S.chipSig = ''; updateChips(); kpRender();
}

function addPlay() {
  const amount = Number(KP.amt);
  const err = validPlay(KP.num, amount);
  if (err) { toast(err, 'bad'); if (!TYPE_BY_LEN[KP.num.length]) KP.f = 'num'; return kpRender(); }
  if (!pushPlays([{ number: KP.num, amount }])) return;
  KP.num = ''; KP.f = 'num'; // el monto se queda para la próxima jugada
  kpRender();
}

// ---- SP: Super Palé. La tecla SP abre un menú aparte (como L) para escoger 2 loterías.
// Con las 2 escogidas el SP queda ACTIVO: todos los palés que se escriban se venden como
// Super Palé de esas 2 loterías. Para volver al palé normal: SP → Quitar SP, o escoger
// loterías con la L. Gana si cada número sale en primera en una de las dos (en cualquier orden).
function spModal() {
  if (KP.mode || KP.edit) return;
  S.spPick = S.sp ? [...S.sp] : [];
  spPaint();
}
function spPaint() {
  const lots = S.boot.lotteries;
  const pick = S.spPick;
  openModal(`<div class="sp-menu"><div class="sp-head"><b>SUPER PALÉ</b><span>${S.sp ? 'ACTIVO' : ''}</span></div>
    <p class="muted" style="margin:0 0 8px">Escoja <b>2 loterías</b>. Todos los palés que venda se harán Super Palé hasta que quite el SP.</p>
    <div class="chips">${lots.map((l) => {
      const open = isOpen(l);
      return `<button class="chip ${pick.includes(l.id) ? 'on' : ''} ${open ? '' : 'closed'}" data-act="sp-chip" data-id="${esc(l.id)}">
        ${esc(l.name)}<small>${open ? 'Cierra ' : 'Cerró '}${fmt12(l.closeTime)}</small></button>`;
    }).join('')}</div>
    <div class="muted center" style="margin-top:8px">${pick.length}/2 escogidas</div>
    <div class="row" style="gap:8px;margin-top:12px">
      ${S.sp ? '<button class="btn line grow" data-act="sp-off">Quitar SP</button>' : '<button class="btn gray grow" data-act="close-modal">Cancelar</button>'}
      <button class="btn red grow" data-act="sp-ok" ${pick.length === 2 ? '' : 'disabled'}>Listo</button></div></div>`);
}
function spChip(id) {
  const l = S.boot.lotteries.find((x) => x.id === id);
  if (l && !isOpen(l)) return toast(`Lotería cerrada: ${l.name}`, 'bad');
  const i = S.spPick.indexOf(id);
  if (i >= 0) S.spPick.splice(i, 1);
  else if (S.spPick.length >= 2) return toast('Solo 2 loterías para el Super Palé', 'bad');
  else S.spPick.push(id);
  spPaint();
}
function spOk() {
  if (S.spPick.length !== 2) return;
  const order = S.boot.lotteries.map((l) => l.id);
  S.sp = [...S.spPick].sort((x, y) => order.indexOf(x) - order.indexOf(y));
  closeModal();
  S.chipSig = ''; updateChips();
  if (KP.num && KP.num.length !== 4) KP.f = 'num';
  kpRender();
  toast('Super Palé activo: escriba los palés', 'ok');
}
function spOff(quiet) {
  if (!S.sp) return;
  S.sp = null;
  closeModal();
  S.chipSig = ''; updateChips(); kpRender();
  if (!quiet) toast('Super Palé quitado: vuelve el palé normal', 'ok');
}

// ---- GP / GT: combinan las quinielas que ya están en el ticket
function combos(arr, k) {
  const out = [];
  const go = (start, acc) => {
    if (acc.length === k) { out.push(acc.join('')); return; }
    for (let i = start; i < arr.length; i++) go(i + 1, [...acc, arr[i]]);
  };
  go(0, []);
  return out;
}
function genStart(type) {
  const nums = [...new Set(S.cart.filter((p) => p.type === 'quiniela').map((p) => p.number))].sort();
  const k = type === 'pale' ? 2 : 3;
  if (nums.length < k) return toast(`Para ${type === 'pale' ? 'GP' : 'GT'} necesita al menos ${k} quinielas en el ticket`, 'bad');
  const list = combos(nums, k);
  // El tope es el del ticket (MAX_PLAYS jugadas contando cada lotería seleccionada), no un número fijo de combinaciones.
  const fit = Math.floor((MAX_PLAYS - S.cart.length) / Math.max(1, S.sel.size));
  if (list.length > fit) return toast(`${list.length} combinaciones no caben en el ticket (caben ${Math.max(0, fit)}): deje menos quinielas`, 'bad');
  KP.mode = 'gen'; KP.edit = null; KP.gen = { type, combos: list, amt: '' };
  kpRender();
}
function genConfirm() {
  const amount = Number(KP.gen.amt);
  for (const c of KP.gen.combos) { const err = validPlay(c, amount); if (err) return toast(err, 'bad'); }
  if (!pushPlays(KP.gen.combos.map((number) => ({ number, amount })))) return;
  toast(`${KP.gen.combos.length} ${KP.gen.type === 'pale' ? 'palé(s)' : 'tripleta(s)'} agregado(s)`, 'ok');
  KP.mode = null; KP.gen = null;
  kpRender();
}

// ---- JU: la pizarra muestra cada jugada UNA vez con las siglas de sus loterías abajo
// ("Palé · NAC - LE · 10.00"); el total cuenta todas las loterías. Modificar o borrar
// una jugada lo hace en todas sus loterías.
function cartGroups() {
  const m = new Map();
  for (const p of S.cart) {
    const k = p.lottery2Id ? `sp|${p.lotteryId}|${p.lottery2Id}|${p.number}|${p.amount}` : `${p.type}|${p.number}|${p.amount}`;
    if (!m.has(k)) m.set(k, { plays: [], lots: [] });
    const g = m.get(k);
    g.plays.push(p);
    if (!g.lots.includes(p.lotteryId)) g.lots.push(p.lotteryId);
  }
  return [...m.values()];
}
function lotAbbr() {
  const m = new Map(S.boot.lotteries.map((l) => [l.id, l]));
  return (id) => { const l = m.get(id); return ((l && l.abbr) || ((l && l.name) || id).replace(/[^A-Za-z0-9]/g, '').slice(0, 3)).toUpperCase(); };
}

// ---- JU: modificar
function editStart(i) {
  const g = cartGroups()[i];
  if (!g) return;
  KP.edit = { i, plays: g.plays, f: 'amount', v: String(g.plays[0].amount) };
  kpRender();
}
function editConfirm() {
  const p = KP.edit.plays[0];
  const number = KP.edit.f === 'number' ? KP.edit.v : p.number;
  const amount = KP.edit.f === 'amount' ? Number(KP.edit.v) : p.amount;
  if (p.type === 'super_pale' && number.length !== 4) return toast('El Super Palé lleva 4 dígitos (un palé)', 'bad');
  const err = validPlay(number, amount);
  if (err) return toast(err, 'bad');
  if (number !== p.number) {
    const clash = repeated(KP.edit.plays.map((x) => ({ ...x, number })), KP.edit.plays);
    if (clash) return toast(`El ${showNumber(number)} ya está en el ticket`, 'bad');
  }
  for (const x of KP.edit.plays) Object.assign(x, { number, amount, type: x.type === 'super_pale' ? 'super_pale' : TYPE_BY_LEN[number.length] });
  S.clientRef = null; KP.edit = null;
  kpRender();
}

// ---- L: todas las loterías
function lotteryModal() {
  S.lotModal = true;
  const lots = S.boot.lotteries;
  openModal(`<h2>Loterías</h2>
    <div class="chips">${lots.map((l) => {
      const open = isOpen(l);
      return `<button class="chip ${S.sel.has(l.id) ? 'on' : ''} ${open ? '' : 'closed'}" data-act="chip" data-id="${esc(l.id)}">
        ${esc(l.name)}<small>${open ? 'Cierra ' : 'Cerró '}${fmt12(l.closeTime)}</small></button>`;
    }).join('')}</div>
    <div class="quick" style="margin-top:10px"><button data-act="sel-all">Todas abiertas</button><button data-act="sel-none">Ninguna</button></div>
    <button class="btn block" data-act="lot-close" style="margin-top:12px">Listo</button>`);
}

// ---- RP: reimprimir el último ticket
async function reprintLast() {
  try {
    let serial = S.lastSerial;
    if (!serial) {
      const { tickets } = await get('/api/pos/tickets');
      serial = tickets.find((t) => t.status !== 'void')?.serial;
    }
    if (!serial) return toast('Todavía no hay tickets hoy', 'bad');
    const { ticket } = await get(`/api/pos/tickets/${encodeURIComponent(serial)}`);
    await printTicket(ticket, true);
    toast(`Reimpreso ${ticket.serial}`, 'ok');
  } catch (e) { toast(e.message, 'bad'); }
}

// ---- CT: copiar las jugadas de un ticket de hoy
// ---- CT: copiar las jugadas de un ticket, con su número o con el QR
function copyTicketModal() {
  openModal(`<h2>Copiar ticket</h2>
    <button class="btn line block" data-act="ct-scan" style="margin:4px 0 6px">▣ Escanear código QR</button>
    <div class="muted center" style="font-size:12px">o escriba el número del ticket</div>
    <label class="f">Ticket</label>
    <input id="ct-no" class="in big mono" style="width:100%" inputmode="numeric" autocomplete="off" placeholder="1048">
    <div class="row" style="gap:8px;margin-top:12px">
      <button class="btn gray grow" data-act="close-modal">Cancelar</button>
      <button class="btn grow" data-act="ct-go">Copiar</button></div>`, (sh) => {
    const inp = sh.querySelector('#ct-no');
    inp.focus();
    inp.addEventListener('input', () => {
      // lector de QR que escribe como teclado
      const m = inp.value.toUpperCase().match(/DOBET:(\d+):/);
      if (m) { inp.value = m[1]; copyTicket(m[1]); return; }
      inp.value = inp.value.replace(/\D/g, '').slice(0, 12);
    });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') ctGo(); });
  });
}
function ctGo() {
  const no = ($('#ct-no')?.value || '').trim();
  if (no.length < 4) return toast('Escriba el número del ticket', 'bad');
  copyTicket(no);
}
function ctScan() {
  readQr((raw) => { copyTicket(raw.split(':')[1]); }, copyTicketModal);
}
async function copyTicket(serial) {
  try {
    const { ticket } = await get(`/api/pos/tickets/${encodeURIComponent(serial)}`);
    if (ticket.status === 'void') toast('Ese ticket está anulado; igual se copian sus jugadas', 'ok');
    const openIds = new Set(S.boot.lotteries.filter(isOpen).map((l) => l.id));
    const plays = (ticket.plays || []).filter((p) => openIds.has(p.lotteryId) && (!p.lottery2Id || openIds.has(p.lottery2Id)));
    const skipped = (ticket.plays || []).length - plays.length;
    if (!plays.length) { closeModal(); return toast('Las loterías de ese ticket ya cerraron', 'bad'); }
    if (S.cart.length + plays.length > MAX_PLAYS) return toast(`Máximo ${MAX_PLAYS} jugadas por ticket`, 'bad');
    const have = new Set(S.cart.map(playKey));
    let added = 0;
    for (const p of plays) {
      const item = p.type === 'super_pale'
        ? { lotteryId: p.lotteryId, lottery2Id: p.lottery2Id, number: p.number, type: 'super_pale', amount: Number(p.amount) }
        : { lotteryId: p.lotteryId, number: p.number, type: TYPE_BY_LEN[p.number.length], amount: Number(p.amount) };
      if (!S.boot.terminal.allowDup && have.has(playKey(item))) continue; // repetida: no se copia (salvo que la terminal las permita)
      have.add(playKey(item)); S.cart.push(item); added++;
    }
    S.clientRef = null;
    closeModal();
    toast(`${added} jugada(s) copiadas${skipped ? ` · ${skipped} de loterías cerradas no se copiaron` : ''}${plays.length - added > 0 ? ` · ${plays.length - added} repetidas no se copiaron` : ''}`, 'ok');
    kpRender();
  } catch (e) { toast(e.message, 'bad'); }
}

// Todas las jugadas de un ticket deben estar en las mismas loterías: si una lotería no tiene alguna de las jugadas
// que sí tienen las otras (por ejemplo tras "quitar todas" y volver a marcar), hay que hacer otro ticket.
function mixedLotteries() {
  const plain = S.cart.filter((p) => !p.lottery2Id);
  const keyOf = (p) => `${p.type}|${p.number}|${p.amount}`;
  const byLot = new Map();
  for (const p of plain) {
    if (!byLot.has(p.lotteryId)) byLot.set(p.lotteryId, new Set());
    byLot.get(p.lotteryId).add(keyOf(p));
  }
  for (const [id, keys] of byLot) {
    const want = new Set(plain.filter((p) => accepts(id, p.type)).map(keyOf));
    if (want.size !== keys.size || [...want].some((k) => !keys.has(k))) return true;
  }
  return false;
}
async function sell(btn) {
  if (!S.cart.length) return toast('El ticket no tiene jugadas', 'bad');
  if (mixedLotteries()) return toast('Todas las jugadas deben ir en las mismas loterías. Haga otro ticket para otras loterías', 'bad');
  if (!S.clientRef) S.clientRef = uuid();
  busy(btn, true, '…');
  try {
    const plays = S.cart.map(({ lotteryId, lottery2Id, number, amount, type }) => (type === 'super_pale'
      ? { type, lotteryId, lottery2Id, number, amount } : { lotteryId, number, amount }));
    const { ticket } = await post('/api/pos/tickets', { clientRef: S.clientRef, plays });
    S.clientRef = null; S.cart = []; S.lastSerial = ticket.serial;
    KP.mode = null; KP.edit = null; KP.num = ''; KP.f = 'num';
    updateCart();
    toast(`Ticket ${ticket.ticketNo || ticket.serial} vendido`, 'ok');
    busy(btn, true, '…');
    await printTicket(ticket, false);
  } catch (e) {
    // Si fue un error de red se conserva clientRef: el reintento no duplica el ticket.
    if (e.status !== 0) S.clientRef = null;
    if (netLost(e)) return;
    toast(e.message, 'bad');
    if (e.status === 400) loadBoot().then(updateChips).catch(() => {});
  } finally {
    // la tecla 🖨 siempre vuelve a quedar lista, se haya impreso o no
    busy(btn, false);
    btn.textContent = '🖨';
  }
}

async function printTicket(ticket, copy) {
  try {
    const s = printerSettings();
    await printLines(ticketReceipt(ticket, S.boot, WIDTH[s.type], { copy }), s);
  } catch (e) {
    toast(`No se pudo imprimir: ${e.message || e}`, 'bad');
    if (!copy && ticket.payCode) {
      // no salió el original: se muestran el número y el serial para no perderlos
      openModal(`<h2>No se pudo imprimir</h2><p class="muted">Anote estos datos o vuelva a imprimir cuando la impresora esté lista.</p>
        <div class="kvbox"><div><span>Ticket</span><b class="mono">${esc(ticket.ticketNo)}</b></div><div><span>Serial</span><b class="mono">${esc(ticket.payCode)}</b></div></div>
        <div class="row" style="gap:8px;margin-top:12px"><button class="btn gray grow" data-act="close-modal">Cerrar</button>
        <button class="btn grow" data-act="print-orig">Imprimir de nuevo</button></div>`);
      S.lastPrinted = ticket;
    } else showTicket(ticket.serial);
  }
}

// =====================================================================  TICKETS
async function viewTickets() {
  S.inTickets = true;
  view().innerHTML = `${backBar('Tickets')}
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
        <div class="grow"><b class="mono" style="font-size:${t.ticketNo ? 16 : 13}px">${t.ticketNo ? `Ticket ${esc(t.ticketNo)}` : esc(t.serial)}</b>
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

// Detalle del ticket con el mismo orden del papel: un bloque por conjunto de loterías, sus jugadas por tipo y el Super Palé en el primer bloque.
// La jugada repetida en la misma lotería va en su propio renglón.
const BLOCK_TITLE = { quiniela: 'QUINIELAS', pale: 'PALES', tripleta: 'TRIPLETAS' };
function ticketBody(plays) {
  const rows = new Map(); // tipo|número|monto#n → { p, lots: [{ id, name, prize, settled }] }
  const sp = new Map();
  for (const p of plays) {
    if (p.lottery2Id) {
      if (!sp.has(p.lottery)) sp.set(p.lottery, []);
      sp.get(p.lottery).push(p);
      continue;
    }
    const base = `${p.type}|${p.number}|${Number(p.amount)}`;
    let n = 0;
    while (rows.has(`${base}#${n}`) && rows.get(`${base}#${n}`).lots.some((x) => x.id === p.lotteryId)) n++;
    const k = `${base}#${n}`;
    if (!rows.has(k)) rows.set(k, { p, lots: [] });
    rows.get(k).lots.push({ id: p.lotteryId, name: p.lottery, prize: Number(p.prize) || 0, settled: !!p.settled });
  }
  const sets = new Map();
  for (const r of rows.values()) {
    const key = r.lots.map((x) => x.id).join(',');
    if (!sets.has(key)) sets.set(key, { lots: r.lots, rows: [] });
    sets.get(key).rows.push(r);
  }
  const groups = [...sets.values()];
  if (!groups.length) groups.push({ lots: [], rows: [] }); // ticket solo de Super Palé
  const prizeCell = (settled, prize, lots) => {
    if (!settled) return '<span class="muted">pend.</span>';
    if (!(prize > 0)) return '—';
    const wins = lots.filter((x) => x.prize > 0);
    const detail = lots.length > 1 ? wins.map((x) => `<div class="muted pz-lot">${esc(x.name)} ${money(x.prize)}</div>`).join('') : '';
    return `<b style="color:var(--green)">${money(prize)}</b>${detail}`;
  };
  const line = (num, amount, cell) => `<div class="tk-row"><span class="mono tk-num">${esc(showNumber(num))}</span><span class="tk-amt">${money(amount)}</span><span class="tk-pz">${cell}</span></div>`;
  return groups.map((g, i) => {
    let h = `<div class="tk-title">LOTERIAS</div>${g.lots.map((x) => `<div class="tk-lot">${esc(x.name)}</div>`).join('')}`;
    if (i === 0) for (const name of sp.keys()) h += `<div class="tk-lot">SP - ${esc(name)}</div>`;
    for (const type of ['quiniela', 'pale', 'tripleta']) {
      const rs = g.rows.filter((r) => r.p.type === type);
      if (!rs.length) continue;
      h += `<div class="tk-title">${BLOCK_TITLE[type]}</div><div class="tk-head"><span>Jugada</span><span>Monto</span><span>Premio</span></div>`;
      h += rs.map((r) => line(r.p.number, r.p.amount, prizeCell(r.lots.every((x) => x.settled), r.lots.reduce((a, x) => a + x.prize, 0), r.lots))).join('');
    }
    if (i === 0 && sp.size) {
      h += '<div class="tk-title">SUPER PALE</div><div class="tk-head"><span>Jugada</span><span>Monto</span><span>Premio</span></div>';
      for (const [name, ps] of sp) {
        if (sp.size > 1) h += `<div class="tk-lot">SP - ${esc(name)}</div>`;
        h += ps.map((p) => line(p.number, p.amount, prizeCell(!!p.settled, Number(p.prize) || 0, [{ name, prize: Number(p.prize) || 0 }]))).join('');
      }
    }
    return h;
  }).join('');
}

// Detalle del ticket. Desde la lista solo se reimprime; pagar y anular se hacen desde el Menú con Ticket + Serial.
async function showTicket(serial, found = null) {
  let t = found;
  if (!t) {
    try { ({ ticket: t } = await get(`/api/pos/tickets/${encodeURIComponent(serial)}`)); }
    catch (e) { toast(e.message, 'bad'); return; }
  }
  const perms = S.boot.terminal.perms;
  const act = found ? found.action : null;
  const canPay = act === 'pay' && t.status === 'valid' && t.allSettled && t.prizeTotal > 0 && perms.pay;
  const canVoid = act === 'void' && t.status === 'valid' && perms.void;
  let why = '';
  if (act === 'pay' && !canPay) why = t.status !== 'valid' ? `El ticket está ${t.status === 'paid' ? 'pagado' : 'anulado'}.` : !(t.prizeTotal > 0) ? 'Este ticket no tiene premio.' : !t.allSettled ? 'Faltan resultados de alguna lotería.' : 'Esta terminal no puede pagar.';
  if (act === 'void' && !canVoid) why = t.status !== 'valid' ? `El ticket está ${t.status === 'paid' ? 'pagado' : 'anulado'}.` : 'Esta terminal no puede anular.';
  S.found = found;
  openModal(`
    <h2 class="mono" style="font-size:${t.ticketNo ? 20 : 15}px">${t.ticketNo ? `Ticket ${esc(t.ticketNo)}` : esc(t.serial)}</h2>
    <div class="muted" style="margin-bottom:8px">${esc(t.printedAt)} · ${statusTag(t)}</div>
    ${ticketBody(t.plays)}
    <div class="total"><span>Total jugado</span><span>${money(t.total)}</span></div>
    ${t.prizeTotal > 0 ? `<div class="total" style="color:var(--green)"><span>Premio</span><span>${money(t.prizeTotal)}</span></div>` : ''}
    ${why ? `<div class="note">${esc(why)}</div>` : ''}
    <div class="row" style="margin-top:12px;flex-wrap:wrap">
      ${act ? '' : `<button class="btn gray grow" data-act="reprint" data-serial="${esc(t.serial)}">Reimprimir</button>`}
      ${canVoid ? `<button class="btn red grow" data-act="void" data-serial="${esc(t.serial)}">Anular</button>` : ''}
      ${canPay ? `<button class="btn green grow" data-act="pay" data-serial="${esc(t.serial)}" data-amt="${t.prizeTotal}">Pagar ${money(t.prizeTotal)}</button>` : ''}
    </div>
    <button class="btn gray block" data-act="close-modal" style="margin-top:8px">Cerrar</button>`);
}

async function ticketAction(kind, serial, amt) {
  const f = S.found && S.found.serial === serial ? S.found : null;
  const label = f && f.ticketNo ? `Ticket ${f.ticketNo}` : `ticket ${serial}`;
  const ok = kind === 'void'
    ? await confirmModal('Anular ticket', `¿Anular el ${label}? Esta acción no se puede deshacer.`, 'Anular')
    : await confirmModal('Pagar premio', `¿Pagar RD$ ${money(amt)} del ${label}?`, 'Pagar');
  if (!ok) return;
  try {
    const r = await post(`/api/pos/tickets/${encodeURIComponent(serial)}/${kind}`, { payCode: f ? f.payCode : undefined });
    S.found = null;
    toast(kind === 'void' ? 'Ticket anulado' : `Pagado RD$ ${money(r.paid)}`, 'ok');
    if (S.tab === 'menu' && S.inTickets && $('#tk-list')) viewTickets();
    else if (S.tab === 'menu' && $('.backbar h3')?.textContent === 'Ticket Pendiente') viewPending();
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
const SUMQ = { from: null, to: null };
const sumShow = () => (Array.isArray(S.cfg.summaryShow) ? S.cfg.summaryShow : SUMMARY_DEFAULT);
// Muestra el recibo en pantalla tal como sale impreso
function receiptHtml(lines) {
  return lines.filter((l) => l.text !== undefined).map((l) => `<div class="rl ${l.align === 'center' ? 'c' : ''} ${l.bold ? 'b' : ''} ${l.big ? 'big' : ''}">${esc(l.text)}</div>`).join('');
}
async function viewSummary() {
  if (!SUMQ.from) { SUMQ.from = S.boot?.businessDate || new Date().toISOString().slice(0, 10); SUMQ.to = SUMQ.from; }
  const show = new Set(sumShow());
  view().innerHTML = `<div class="card sum-form">
      <div class="dates">
        <label>Fecha<br>Desde</label><input type="date" id="sum-from" class="in" value="${SUMQ.from}">
        <label>Fecha<br>Hasta</label><input type="date" id="sum-to" class="in" value="${SUMQ.to}">
      </div>
      <div class="checks">${SUMMARY_SECTIONS.map(([k, t]) => `<label class="ck"><input type="checkbox" data-sec="${k}" ${show.has(k) ? 'checked' : ''}><span>${t}</span></label>`).join('')}</div>
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="btn line grow" data-act="sum-run">Ver resumen</button>
        <button class="btn grow" data-act="print-summary" id="sum-print">Imprimir</button></div>
    </div>
    <div class="card receipt" id="sum-out"><div class="empty">Cargando…</div></div>`;
  await summaryRun();
}
async function summaryRun() {
  const from = $('#sum-from')?.value; const to = $('#sum-to')?.value;
  if (!from || !to) return toast('Elija las fechas', 'bad');
  SUMQ.from = from; SUMQ.to = to;
  const box = $('#sum-out');
  box.innerHTML = '<div class="empty">Cargando…</div>';
  try {
    lastSummary = await get(`/api/pos/summary?from=${from}&to=${to}`);
    summaryPaint();
  } catch (e) { lastSummary = null; box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}
function summaryPaint() {
  const box = $('#sum-out');
  if (!box || !lastSummary) return;
  box.innerHTML = receiptHtml(summaryReceipt(lastSummary, S.boot, 32, sumShow()));
}

// =====================================================================  MENÚ
const MENU = [
  ['Manejo de Tickets', [['m-tickets', 'Tickets'], ['m-void', 'Anular Ticket'], ['m-pay', 'Pagar Ticket'], ['m-summary', 'Resumen de Ventas'], ['m-pending', 'Ticket Pendiente']]],
  ['Administrativo', [['m-cuadre', 'Entregar Cuadre'], ['m-efectivo', 'Recibir Efectivo'], ['m-gasto', 'Registrar Gasto'], ['m-trans', 'Listado Transacciones']]],
  ['Generales', [['m-msgs', 'Ver Mensajes'], ['m-send', 'Enviar Mensajes'], ['m-exit', 'Salir']]],
];
// Opciones del menú que dependen de una opción del consorcio (si el superadministrador la apaga, no salen)
const MENU_FEAT = { 'm-cuadre': 'cobrador', 'm-efectivo': 'cobrador', 'm-gasto': 'cobrador', 'm-trans': 'cobrador', 'm-msgs': 'mensajes-pos', 'm-send': 'mensajes-pos' };
function menuItems() {
  const off = new Set(S.boot?.featuresOff || []);
  return MENU.map(([sec, items]) => [sec, items.filter(([act]) => !off.has(MENU_FEAT[act]))]).filter(([, items]) => items.length);
}
async function viewMenu() {
  S.inTickets = false;
  view().innerHTML = `<div class="menu">${menuItems().map(([sec, items]) => `<div class="menu-sec">${sec}</div>
    ${items.map(([act, t]) => `<button class="menu-item ${act === 'm-exit' ? 'exit' : ''}" data-act="${act}">${t}
      ${act === 'm-msgs' ? '<span class="badge hidden" id="msg-badge"></span>' : ''}<span class="chev">›</span></button>`).join('')}`).join('')}</div>`;
  if ((S.boot?.featuresOff || []).includes('mensajes-pos')) return;
  try {
    const { unread } = await get('/api/pos/messages?markRead=0');
    const bd = $('#msg-badge');
    if (bd && unread) { bd.textContent = unread; bd.classList.remove('hidden'); }
  } catch { /* sin conexión: el menú funciona igual */ }
}
function backBar(title) {
  return `<div class="backbar"><button class="btn line sm" data-act="m-back">‹ Menú</button><h3>${esc(title)}</h3></div>`;
}

// ---- Anular / Pagar: número de ticket + serial, o escanear el QR
function serialModal(kind, ticketNo = '') {
  S.findKind = kind;
  openModal(`<h2>${kind === 'void' ? 'Anular Ticket' : 'Pagar Ticket'}</h2>
    <button class="btn line block" data-act="m-scan" style="margin:4px 0 6px">▣ Escanear código QR</button>
    <div class="muted center" style="font-size:12px">o escriba los datos del ticket</div>
    <label class="f">Ticket</label>
    <input id="m-tno" class="in big mono" style="width:100%" inputmode="numeric" autocomplete="off" placeholder="1048" value="${esc(ticketNo)}">
    <label class="f">Serial</label>
    <input id="m-code" class="in big mono" style="width:100%" autocomplete="off" autocapitalize="characters" placeholder="482915-KXT" maxlength="10">
    <div class="row" style="gap:8px;margin-top:12px">
      <button class="btn gray grow" data-act="close-modal">Cancelar</button>
      <button class="btn grow ${kind === 'void' ? 'red' : ''}" data-act="m-find">Buscar</button></div>`, (sh) => {
    const tno = sh.querySelector('#m-tno'); const code = sh.querySelector('#m-code');
    (ticketNo ? code : tno).focus();
    tno.addEventListener('input', () => {
      // un lector de QR que escribe como teclado: DOBET:1048:482915KXT
      const m = tno.value.toUpperCase().match(/DOBET:(\d+):([0-9A-Z]{9})/);
      if (m) { tno.value = m[1]; code.value = `${m[2].slice(0, 6)}-${m[2].slice(6)}`; findSerial(); return; }
      tno.value = tno.value.replace(/\D/g, '').slice(0, 12);
    });
    code.addEventListener('input', () => {
      const v = code.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 9);
      code.value = v.length > 6 ? `${v.slice(0, 6)}-${v.slice(6)}` : v;
    });
    tno.addEventListener('keydown', (e) => { if (e.key === 'Enter') code.focus(); });
    code.addEventListener('keydown', (e) => { if (e.key === 'Enter') findSerial(); });
  });
}
async function findSerial(qr) {
  const body = qr ? { qr } : { ticketNo: ($('#m-tno')?.value || '').trim(), payCode: ($('#m-code')?.value || '').trim() };
  if (!qr && !body.ticketNo) return toast('Escriba el número del ticket', 'bad');
  if (!qr && body.payCode.replace(/[^0-9A-Z]/gi, '').length !== 9) return toast('Escriba el serial (6 números y 3 letras)', 'bad');
  try {
    const { ticket } = await post('/api/pos/tickets/find', body);
    closeModal();
    showTicket(ticket.serial, { ...ticket, action: S.findKind });
  } catch (e) { toast(e.message, 'bad'); }
}
// Lector de QR con ZXing (en JavaScript, dentro de la app): no necesita los servicios de Google
// y funciona en cualquier Android, también en las POS viejas.
let QR = null;
/** Abre la cámara y lee el QR del ticket. onRead(texto) recibe "DOBET:1048:482915KXT"; back() vuelve a la ventana anterior. */
async function readQr(onRead, back) {
  openModal(`<h2>Escanear código QR</h2>
    <div id="qr-reader" class="qr-reader"></div>
    <div class="muted center" style="margin-top:6px">Apunte al código QR del ticket</div>
    <button class="btn gray block" data-act="qr-cancel" style="margin-top:10px">Cancelar</button>`);
  S.qrBack = back;
  try {
    QR = new Html5Qrcode('qr-reader', { formatsToSupport: [Html5QrcodeSupportedFormats.QR_CODE], verbose: false });
    await QR.start({ facingMode: 'environment' }, { fps: 10, qrbox: { width: 230, height: 230 } }, async (text) => {
      const raw = String(text || '').trim();
      await qrStop();
      if (!/^DOBET:\d+:[0-9A-Z]{9}$/i.test(raw)) { closeModal(); back(); return toast('Ese QR no es de un ticket DObet', 'bad'); }
      onRead(raw);
    }, () => {});
    // si cierran la ventana de otra forma, se apaga la cámara
    const iv = setInterval(() => { if (!QR || !document.getElementById('qr-reader')) { clearInterval(iv); qrStop(); } }, 500);
  } catch (e) {
    await qrStop();
    closeModal();
    back();
    const m = String(e?.message || e);
    toast(/permis|NotAllowed/i.test(m) ? 'Permita el uso de la cámara para leer el QR.' : 'No se pudo abrir la cámara. Escriba el número del ticket.', 'bad');
  }
}
function scanQr() {
  const kind = S.findKind;
  readQr((raw) => { S.findKind = kind; findSerial(raw); }, () => serialModal(kind));
}
async function qrStop() {
  const q = QR; QR = null;
  if (!q) return;
  try { if (q.isScanning) await q.stop(); q.clear(); } catch { /* ya estaba detenido */ }
}

// ---- Ticket Pendiente: ganadores sin pagar
async function viewPending() {
  view().innerHTML = `${backBar('Ticket Pendiente')}<div class="card"><div class="empty">Cargando…</div></div>`;
  try {
    const { tickets } = await get('/api/pos/tickets-pending');
    const tot = tickets.reduce((s, t) => s + t.prize, 0);
    view().querySelector('.card').innerHTML = tickets.length ? `<div class="list">${tickets.map((t) => `
      <div class="item" data-act="${t.ticketNo ? 'pend-pay' : 'open-ticket'}" data-no="${esc(t.ticketNo || '')}" data-serial="${esc(t.serial)}" style="cursor:pointer">
        <div class="grow"><b class="mono" style="font-size:${t.ticketNo ? 16 : 13}px">${t.ticketNo ? `Ticket ${esc(t.ticketNo)}` : esc(t.serial)}</b><div class="muted" style="font-size:12px">${esc(t.printedAt)}</div></div>
        <div class="right"><b>${money(t.prize)}</b><div class="muted" style="font-size:11px">premio</div></div></div>`).join('')}</div>
      <div class="total"><span>${tickets.length} pendiente${tickets.length === 1 ? '' : 's'}</span><span>${money(tot)}</span></div>
      <div class="note">Toque un ticket para pagarlo: le pedirá el Serial del ticket.</div>`
      : '<div class="empty">No hay premios pendientes de pago</div>';
  } catch (e) { failed(e, 'm-pending'); }
}

// ---- Entregar Cuadre / Recibir Efectivo / Registrar Gasto
const MOVE_UI = {
  cuadre: { title: 'Entregar Cuadre', help: 'Dinero que la banca le entrega al cobrador. Resta del balance de la banca.', btn: '' },
  efectivo: { title: 'Recibir Efectivo', help: 'Dinero que el cobrador le entrega a la banca. Suma al balance de la banca.', btn: '' },
  gasto: { title: 'Registrar Gasto', help: 'Gasto pagado con dinero de la banca. Resta del balance.', btn: 'red' },
};
const MV = { kind: null, ref: null, pending: null };
async function viewMove(kind) {
  const ui = MOVE_UI[kind];
  MV.kind = kind; MV.ref = uuid();
  view().innerHTML = `${backBar(ui.title)}<div class="card"><div class="empty">Cargando…</div></div>`;
  view().querySelector('.card').innerHTML = `<div class="note" style="margin-top:0">${ui.help}</div>
    ${kind === 'gasto' ? '<label class="f">Concepto</label><input id="mv-note" class="in" style="width:100%" maxlength="200" placeholder="Ej. Luz, agua, papel" autocomplete="off">' : ''}
    <label class="f">Monto</label><input id="mv-amt" class="in big" style="width:100%" inputmode="decimal" placeholder="0.00" autocomplete="off">
    ${kind !== 'gasto' ? '<label class="f">Nota (opcional)</label><input id="mv-note" class="in" style="width:100%" maxlength="200" autocomplete="off">' : ''}
    <button class="btn block ${ui.btn}" data-act="mv-save" style="margin-top:14px">${kind === 'efectivo' ? 'Recibir' : 'Guardar'}</button>`;
}
async function moveSave(btn) {
  const ui = MOVE_UI[MV.kind];
  const amount = Number(($('#mv-amt').value || '').replace(/,/g, ''));
  if (!(amount >= 1)) return toast('Escriba un monto válido', 'bad');
  const note = ($('#mv-note')?.value || '').trim();
  if (MV.kind === 'gasto' && !note) return toast('Escriba el concepto del gasto', 'bad');
  {
    // Recibir Efectivo y Registrar Gasto: solo con el token del mensajero
    openModal(`<h2>Token del mensajero</h2>
      <p class="muted">${MV.kind === 'gasto' ? 'Gasto' : 'Recibir'} RD$ ${money(amount)}${note ? ` · ${esc(note)}` : ''}</p>
      <input id="mv-token" class="in big mono" style="width:100%" type="password" inputmode="numeric" autocomplete="off" placeholder="Token">
      <div class="row" style="gap:8px;margin-top:12px">
        <button class="btn gray grow" data-act="close-modal">Cancelar</button>
        <button class="btn grow" data-act="mv-token-go">Guardar</button></div>`, (sh) => {
      const inp = sh.querySelector('#mv-token');
      inp.focus();
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') moveSend(sh.querySelector('[data-act="mv-token-go"]')); });
    });
    MV.pending = { amount, note };
    return;
  }
}
async function moveSend(btn) {
  const ui = MOVE_UI[MV.kind];
  const { amount, note } = MV.pending;
  const token = ($('#mv-token')?.value || '').trim();
  if (!token) return toast('Escriba el token del mensajero', 'bad');
  busy(btn, true, 'Guardando…');
  try {
    const { move } = await post('/api/pos/moves', { kind: MV.kind, amount, note, token, clientRef: MV.ref });
    closeModal();
    MV.ref = uuid();
    toast(`${ui.title}: RD$ ${money(move.amount)}${move.collector ? ` · ${move.collector}` : ''}`, 'ok');
    try { const s = printerSettings(); await printLines(moveReceipt(move, S.boot, WIDTH[s.type]), s); } catch (e) { toast(`Guardado, pero no se pudo imprimir: ${e.message || e}`, 'bad'); }
    viewTransactions();
  } catch (e) {
    toast(e.message, 'bad'); busy(btn, false);
    const inp = $('#mv-token'); if (inp) { inp.value = ''; inp.focus(); }
  }
}

// ---- Entregar Cuadre: Monto en Caja = Balance Anterior; se guarda solo con el token del mensajero
const CU = { data: null, ref: null };
async function viewCuadre() {
  CU.ref = uuid();
  view().innerHTML = `${backBar('Entrega de Cuadre')}<div class="card"><div class="empty">Cargando…</div></div>`;
  try { CU.data = await get('/api/pos/cuadre'); } catch (e) { return failed(e, 'm-cuadre'); }
  const cu = CU.data;
  const dmy = (iso) => (iso ? String(iso).slice(0, 10).split('-').reverse().join('-') : 'Sin cuadres');
  view().querySelector('.card').outerHTML = `<div class="card cuadre">
      <div class="kv"><span>Fecha último cuadre</span><b>${dmy(cu.lastCuadre)}</b></div>
      <label class="f">Monto en Caja</label>
      <input id="cu-amt" class="in big" style="width:100%" inputmode="decimal" autocomplete="off" value="${cu.prev > 0 ? cu.prev.toFixed(2) : '0'}">
      <label class="ck" style="margin-top:6px"><input type="checkbox" id="cu-copy" ${S.cfg.cuadreCopy === false ? '' : 'checked'}><span>Imprimir Copia</span></label>
      <div class="kv diff"><span>Diferencia</span><b id="cu-diff"></b></div>
      <div class="kv big"><span>Balance Anterior</span><b>${money(cu.prev)}</b></div>
      ${cu.cuadradoHoy ? `<div class="note" style="margin-top:0">Ya entregó ${money(cu.cuadradoHoy)} hoy.</div>` : ''}
      <div class="kv"><span>Balance Día</span><b>${money(cu.balance)}</b></div>
    </div>
    <div class="card cuadre"><h3 class="bar">Resumen de Ventas (hoy)</h3>
      <div class="kv"><span>Lotería</span><b>${money(cu.sales.lottery)}</b></div>
      <div class="kv"><span>TK Pend/Otra</span><b>${money(cu.sales.pending)}</b></div>
      <div class="kv"><span>Ventas Recargas</span><b>${money(cu.sales.recharges)}</b></div>
      <div class="kv"><span>Otras Ventas</span><b>${money(cu.sales.other)}</b></div>
      <div class="kv big"><span>Total</span><b>${money(cu.sales.total)}</b></div>
    </div>
    <div class="row" style="gap:8px;margin-bottom:12px">
      <button class="btn line grow" data-act="cu-clear">Limpiar</button>
      <button class="btn grow" data-act="cu-go">Cuadrar</button></div>`;
  cuadreDiff();
  $('#cu-amt').addEventListener('input', cuadreDiff);
}
function cuadreAmt() { return Number(($('#cu-amt')?.value || '0').replace(/,/g, '')) || 0; }
// Diferencia = Balance Anterior − Monto en Caja (lo que se queda sin entregar)
function cuadreDiff() {
  const el = $('#cu-diff');
  if (!el || !CU.data) return;
  const d = Math.round((CU.data.prev - cuadreAmt()) * 100) / 100;
  el.textContent = money(d);
  el.className = d > 0 ? 'neg' : 'pos';
}
function cuadreGo() {
  const amount = cuadreAmt();
  if (!(amount >= 1)) return toast('Escriba el monto en caja', 'bad');
  const d = Math.round((CU.data.prev - amount) * 100) / 100;
  openModal(`<h2>Token del mensajero</h2>
    <p class="muted">Entregar RD$ ${money(amount)}${d ? ` · Diferencia ${money(d)}` : ''}</p>
    <input id="cu-token" class="in big mono" style="width:100%" type="password" inputmode="numeric" autocomplete="off" placeholder="Token">
    <div class="row" style="gap:8px;margin-top:12px">
      <button class="btn gray grow" data-act="close-modal">Cancelar</button>
      <button class="btn grow" data-act="cu-save">Guardar cuadre</button></div>`, (sh) => {
    const inp = sh.querySelector('#cu-token');
    inp.focus();
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') cuadreSave(sh.querySelector('[data-act="cu-save"]')); });
  });
}
async function cuadreSave(btn) {
  const token = ($('#cu-token')?.value || '').trim();
  if (!token) return toast('Escriba el token del mensajero', 'bad');
  const amount = cuadreAmt();
  const cu = CU.data;
  const d = Math.round((cu.prev - amount) * 100) / 100;
  const copy = $('#cu-copy').checked;
  S.cfg.cuadreCopy = copy; saveCfg();
  busy(btn, true, 'Guardando…');
  try {
    const { move } = await post('/api/pos/moves', { kind: 'cuadre', amount, token, note: d ? `Diferencia ${money(d)}` : '', clientRef: CU.ref });
    closeModal();
    CU.ref = uuid();
    toast(`Cuadre guardado: RD$ ${money(move.amount)} · ${move.collector}`, 'ok');
    try {
      const s = printerSettings();
      await printLines(cuadreReceipt(move, cu, S.boot, WIDTH[s.type]), s);
      if (copy) await printLines(cuadreReceipt(move, cu, S.boot, WIDTH[s.type], { copy: true }), s);
    } catch (e) { toast(`Guardado, pero no se pudo imprimir: ${e.message || e}`, 'bad'); }
    viewCuadre();
  } catch (e) {
    toast(e.message, 'bad'); busy(btn, false);
    const inp = $('#cu-token'); if (inp) { inp.value = ''; inp.focus(); }
  }
}

// ---- Listado de transacciones
const TQ = { from: null, to: null };
async function viewTransactions() {
  if (!TQ.from) { TQ.from = S.boot?.businessDate || new Date().toISOString().slice(0, 10); TQ.to = TQ.from; }
  view().innerHTML = `${backBar('Listado Transacciones')}
    <div class="card sum-form"><div class="dates">
      <label>Fecha<br>Desde</label><input type="date" id="tr-from" class="in" value="${TQ.from}">
      <label>Fecha<br>Hasta</label><input type="date" id="tr-to" class="in" value="${TQ.to}"></div></div>
    <div class="card" id="tr-out"><div class="empty">Cargando…</div></div>`;
  await transRun();
}
async function transRun() {
  TQ.from = $('#tr-from').value; TQ.to = $('#tr-to').value;
  const box = $('#tr-out');
  try {
    const { moves, totals } = await get(`/api/pos/moves?from=${TQ.from}&to=${TQ.to}`);
    box.innerHTML = moves.length ? `<div class="list">${moves.map((m) => `<div class="item">
        <div class="grow"><b>${esc(m.title)}</b><div class="muted" style="font-size:12px">${esc(m.at)}${m.collector ? ` · ${esc(m.collector)}` : ''}${m.note ? ` · ${esc(m.note)}` : ''}</div></div>
        <div class="right"><b class="${m.sign > 0 ? 'pos' : 'neg'}">${m.sign > 0 ? '+' : '−'}${money(m.amount)}</b></div></div>`).join('')}</div>
      <table class="t" style="margin-top:8px"><tbody>
        <tr><td>Entregado (cuadre)</td><td class="right neg">−${money(totals.cobro)}</td></tr>
        <tr><td>Recibido (efectivo)</td><td class="right pos">+${money(totals.entrega)}</td></tr>
        <tr><td>Gastos</td><td class="right neg">−${money(totals.gasto)}</td></tr></tbody></table>`
      : '<div class="empty">No hay transacciones en esas fechas</div>';
  } catch (e) { box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

// ---- Mensajes
async function viewMessages() {
  view().innerHTML = `${backBar('Ver Mensajes')}<div class="card"><div class="empty">Cargando…</div></div>`;
  try {
    const { messages } = await get('/api/pos/messages');
    view().querySelector('.card').innerHTML = messages.length ? messages.map((m) => `
      <div class="msg ${m.fromOffice ? 'in' : 'out'} ${m.unread ? 'new' : ''}">
        <div class="who">${m.fromOffice ? `Oficina${m.toAll ? ' · a todas las bancas' : ''}` : 'Usted'} <span>${esc(m.at)}</span></div>
        <div>${esc(m.body)}</div></div>`).join('')
      : '<div class="empty">No hay mensajes</div>';
  } catch (e) { failed(e, 'm-msgs'); }
}
function viewSendMessage() {
  view().innerHTML = `${backBar('Enviar Mensajes')}<div class="card">
    <label class="f">Mensaje para la oficina</label>
    <textarea id="msg-body" class="in" rows="5" maxlength="500" style="width:100%;resize:vertical" placeholder="Escriba su mensaje…"></textarea>
    <button class="btn block" data-act="msg-send" style="margin-top:12px">Enviar</button></div>`;
}
async function sendMessage(btn) {
  const body = ($('#msg-body').value || '').trim();
  if (!body) return toast('Escriba el mensaje', 'bad');
  busy(btn, true, 'Enviando…');
  try { await post('/api/pos/messages', { body }); toast('Mensaje enviado a la oficina', 'ok'); viewMessages(); } catch (e) { toast(e.message, 'bad'); busy(btn, false); }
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
  view().innerHTML = `
    <div class="card"><h3>Impresora</h3>
      <label class="f">Tipo</label>
      <select id="pr-type" class="in">
        <option value="" ${p.type ? '' : 'selected'}>Según el administrador (${esc(PRINTER_LABELS[S.boot.terminal.printerType])})</option>
        ${Object.entries(PRINTER_LABELS).map(([k, v]) => `<option value="${k}" ${p.type === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}
      </select>
      ${printerPart(eff, p)}
      <button class="btn gray block" data-act="test-print" style="margin-top:12px">Prueba de impresión</button>
    </div>
    <div class="card"><h3>Terminal</h3>
      <div class="muted" style="font-size:13px;line-height:1.6">
        Terminal: ${esc(S.boot.terminal.name)} (${esc(S.boot.terminal.cashier)})<br>
        ID del dispositivo: <span class="mono">${esc(S.deviceId)}</span><br>
        Versión ${VERSION} · Navegador Chrome ${WEBVIEW}</div>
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
    const inner = `<div class="item"><div class="grow"><b>${esc(SUNMI_INNER.name)}</b><div class="muted mono" style="font-size:11px">${SUNMI_INNER.address}</div></div>
      <button class="btn sm" data-act="bt-pick" data-addr="${SUNMI_INNER.address}" data-name="${esc(SUNMI_INNER.name)}">Usar</button></div>`;
    box.innerHTML = inner + (devices.length ? devices.map((d) => `
      <div class="item"><div class="grow"><b>${esc(d.name || 'Sin nombre')}</b><div class="muted mono" style="font-size:11px">${esc(d.address)}</div></div>
      <button class="btn sm" data-act="bt-pick" data-addr="${esc(d.address)}" data-name="${esc(d.name || '')}">Usar</button></div>`).join('')
      : '<div class="empty">Buscando impresoras…</div>');
  };
  openModal(`<h2>Impresoras Bluetooth</h2><div class="list" id="bt-list"></div>
    <button class="btn gray block" data-act="close-modal" style="margin-top:10px">Cerrar</button>`);
  paint();
  try {
    await scanBluetooth((d) => { devices = d; paint(); });
    if (!devices.length && $('#bt-list')) { paint(); $('#bt-list').lastElementChild.outerHTML = '<div class="empty">No se encontró otra. Verifique que esté encendida y emparejada.</div>'; }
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
    if (S.screen === 'pos' && S.tab === 'settings') viewSettings(); else printerModal();
  } catch (e) { toast(e.message || 'No se pudo conectar', 'bad'); busy(btn, false); }
}

// =====================================================================  eventos
const actions = {
  login: (el) => doLogin(el),
  retry: () => enterSession(),
  logout: () => logout(),
  tab: (el) => setTab(el.dataset.v),
  reload: () => renderTab(),
  chip: (el) => chipToggle(el.dataset.id),
  'sel-all': () => {
    S.boot.lotteries.filter(isOpen).forEach((l) => { if (!S.sel.has(l.id)) { S.sel.add(l.id); copyToLottery(l.id); } });
    S.chipSig = ''; updateChips(); kpRender();
  },
  'sel-none': () => { S.sel.clear(); S.chipSig = ''; updateChips(); },
  'kp-d': (el) => kpDigit(el.dataset.d),
  'kp-del': () => kpDel(),
  'kp-e': () => kpEnter(),
  'kp-field': (el) => { if (KP.mode === 'gen') return; KP.edit = null; KP.f = el.dataset.f; kpRender(); },
  'kp-ju': () => { KP.mode = KP.mode === 'ju' ? null : 'ju'; KP.edit = null; KP.gen = null; kpRender(); },
  'kp-gp': () => genStart('pale'),
  'kp-gt': () => genStart('tripleta'),
  'kp-sp': () => spModal(),
  'sp-chip': (el) => spChip(el.dataset.id),
  'sp-ok': () => spOk(),
  'sp-off': () => spOff(),
  'kp-l': () => { spOff(true); lotteryModal(); },
  'lot-close': () => { S.lotModal = false; closeModal(); },
  'kp-rp': () => reprintLast(),
  'kp-ct': () => copyTicketModal(),
  'ct-go': () => ctGo(),
  'ct-scan': () => ctScan(),
  'kp-cancel': () => { KP.mode = null; KP.gen = null; kpRender(); },
  'kp-edit': (el) => editStart(Number(el.dataset.i)),
  'kp-edit-f': (el) => { const p = KP.edit.plays[0]; KP.edit.f = el.dataset.f; KP.edit.v = el.dataset.f === 'number' ? p.number : String(p.amount); kpRender(); },
  'kp-edit-x': () => { KP.edit = null; kpRender(); },
  rm: (el) => {
    const g = cartGroups()[Number(el.dataset.i)];
    if (g) S.cart = S.cart.filter((p) => !g.plays.includes(p));
    S.clientRef = null; KP.edit = null; updateCart();
  },
  clear: () => { S.cart = []; S.clientRef = null; KP.edit = null; updateCart(); },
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
  'sum-run': () => summaryRun(),
  'm-back': () => viewMenu(),
  'm-tickets': () => viewTickets(),
  'm-void': () => serialModal('void'),
  'm-pay': () => serialModal('pay'),
  'm-find': () => findSerial(),
  'm-scan': () => scanQr(),
  'qr-cancel': async () => { await qrStop(); closeModal(); if (S.qrBack) S.qrBack(); },
  'print-orig': () => { closeModal(); if (S.lastPrinted) printTicket(S.lastPrinted, false); },
  'pend-pay': (el) => serialModal('pay', el.dataset.no),
  'm-summary': () => setTab('summary'),
  'm-pending': () => viewPending(),
  'm-cuadre': () => viewCuadre(),
  'cu-go': () => cuadreGo(),
  'cu-save': (el) => cuadreSave(el),
  'cu-clear': () => { $('#cu-amt').value = CU.data.prev > 0 ? CU.data.prev.toFixed(2) : '0'; cuadreDiff(); },
  'm-efectivo': () => viewMove('efectivo'),
  'm-gasto': () => viewMove('gasto'),
  'mv-save': (el) => moveSave(el),
  'mv-token-go': (el) => moveSend(el),
  'm-trans': () => viewTransactions(),
  'm-msgs': () => viewMessages(),
  'm-send': () => viewSendMessage(),
  'msg-send': (el) => sendMessage(el),
  'm-exit': async () => { if (await confirmModal('Salir', '¿Cerrar la sesión de esta terminal?', 'Salir')) logout(); },
  'print-summary': async (el) => {
    if (!lastSummary) return toast('Primero vea el resumen', 'bad');
    busy(el, true, 'Imprimiendo…');
    try {
      const s = printerSettings();
      await printLines(summaryReceipt(lastSummary, S.boot, WIDTH[s.type], sumShow()), s);
    } catch (e) { toast(`No se pudo imprimir: ${e.message || e}`, 'bad'); }
    busy(el, false);
  },
  'test-print': (el) => testPrint(el),
  'bt-scan': () => btScan(),
  'bt-pick': (el) => btPick(el.dataset.addr, el.dataset.name, el),
  'close-modal': () => closeModal(),
  gear: () => gearMenu(),
  'fu-download': () => { toast('Descargando la actualización…', 'ok'); window.open(forceUrl, '_system') || (window.location.href = forceUrl); },
  'fu-retry': async () => { if (!(await checkUpdate())) init(); },
  'g-printer': () => printerModal(),
  'g-download': () => downloadModal(),
  'dl-go': (el) => downloadGo(el),
  'g-code': () => codeModal(),
  'copy-code': async (el) => {
    // eslint-disable-next-line compat/compat -- si no existe, el catch muestra el código
    try { await navigator.clipboard.writeText(el.dataset.code); toast('Código copiado', 'ok'); } catch { toast(el.dataset.code); }
  },
  'rc-op': (el) => { RC.op = Number(el.dataset.id); RC.clientRef = null; viewRecharges(); },
  'rc-quick': (el) => { $('#rc-amt').value = el.dataset.v; },
  'rc-sell': (el) => rechargeSell(el),
  'rc-print': (el) => { const x = (RC.today || []).find((r) => r.id === Number(el.dataset.id)); if (x) printRecharge(x); },
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.act];
  if (fn) fn(el, e);
});

// Resumen: casillas y fechas
document.addEventListener('change', (e) => {
  if (e.target.dataset?.sec) {
    S.cfg.summaryShow = [...document.querySelectorAll('[data-sec]')].filter((x) => x.checked).map((x) => x.dataset.sec);
    saveCfg();
    summaryPaint();
  } else if (e.target.id === 'tr-from' || e.target.id === 'tr-to') {
    if (e.target.id === 'tr-from' && $('#tr-to').value < e.target.value) $('#tr-to').value = e.target.value;
    transRun();
  } else if (e.target.id === 'sum-from' || e.target.id === 'sum-to') {
    if (e.target.id === 'sum-from' && $('#sum-to').value < e.target.value) $('#sum-to').value = e.target.value;
    summaryRun();
  }
});

document.addEventListener('keydown', (e) => {
  if (S.screen === 'pos' && S.tab === 'sell' && !document.querySelector('.sheet') && !/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) {
    if (/^\d$/.test(e.key)) { kpDigit(e.key); e.preventDefault(); return; }
    if (e.key === 'Backspace') { kpDel(); e.preventDefault(); return; }
    if (e.key === 'Enter') { kpEnter(); e.preventDefault(); return; }
  }
  if (e.key !== 'Enter') return;
  if (e.target.id === 'dl-code') { actions['dl-go']($('[data-act="dl-go"]')); return; }
  if (S.screen === 'login' && $('#lg-go')) actions.login($('#lg-go'));

});

init().catch((e) => {
  window.__booted = true;
  app().innerHTML = `<div class="login"><div class="err">Error al iniciar: ${esc(e.message || e)}</div></div>`;
});
