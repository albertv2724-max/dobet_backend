import { registerPlugin } from '@capacitor/core';
import { CapacitorThermalPrinter } from 'capacitor-thermal-printer';
import {
  SunmiPrinter, BarcodeSymbologyEnum, BarcodeTextPositionEnum,
} from '@kduma-autoid/capacitor-sunmi-printer';
import { money } from './util.js';
import qrcode from 'qrcode-generator';

/** Caracteres por línea según el tipo de impresora. */
export const WIDTH = { sunmi_bt: 32, sunmi: 32, bt58: 32, bt80: 48 };
export const PRINTER_LABELS = {
  sunmi_bt: 'Sunmi integrada (Bluetooth)',
  sunmi: 'Sunmi integrada (servicio)',
  bt58: 'Bluetooth 58 mm',
  bt80: 'Bluetooth 80 mm',
};
/** La impresora interna de los Sunmi aparece en el Bluetooth como "InnerPrinter" con esta dirección fija. */
export const SUNMI_INNER = { address: '00:11:22:33:44:55', name: 'InnerPrinter (Sunmi integrada)' };

// Si la impresora no responde, se avisa en vez de quedarse "Imprimiendo…" para siempre.
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

// Las impresoras térmicas suelen imprimir mal las tildes: se normaliza a ASCII.
const ascii = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7E]/g, '?');

const line = (text, o = {}) => ({ text, ...o });
const cols = (left, right, w) => {
  const l = ascii(left); const r = ascii(right);
  const gap = Math.max(1, w - l.length - r.length);
  return l + ' '.repeat(gap) + r;
};
const rule = (w) => '-'.repeat(w);

// En el ticket las jugadas salen abreviadas.
const TYPE_LABEL = { quiniela: 'QN', pale: 'PL', tripleta: 'TRPT', super_pale: 'SP' };
const showNumber = (n) => n.match(/../g).join('-');

// ------------------------------------------------------------------ recibos (modelo neutro)
/** Abreviatura de cada lotería (la del panel; si no tiene, las 3 primeras letras). */
function lotteryAbbr(boot) {
  const m = new Map((boot.lotteries || []).map((l) => [l.id, l.abbr]));
  const names = new Map((boot.lotteries || []).map((l) => [l.id, l.name]));
  return (id) => ascii(String(m.get(id) || (names.get(id) || id).replace(/[^A-Za-z0-9]/g, '').slice(0, 3)).toUpperCase());
}

export function ticketReceipt(ticket, boot, w, { copy = false } = {}) {
  const b = boot.banca;
  const out = [];
  const qr = ticket.ticketNo && ticket.payCode && !copy ? `DOBET:${ticket.ticketNo}:${ticket.payCode.replace('-', '')}` : null;
  if (qr) {
    // Original con QR: la cabecera va como imagen, con el texto a la izquierda y el QR a la derecha
    const left = [{ text: b.header1 || 'DObet', bold: true, big: true }];
    if (b.header2) left.push({ text: b.header2 });
    left.push({ text: `${b.code} - ${b.name}` });
    if (b.address) left.push({ text: b.address });
    if (b.phone) left.push({ text: `Tel: ${b.phone}` });
    left.push({ text: `Ticket: ${ticket.ticketNo}`, bold: true, big: true });
    left.push({ text: `Serial: ${ticket.payCode}`, bold: true });
    // si la impresora no puede imprimir imagen, estas líneas salen como antes
    const fallback = [
      line(b.header1 || 'DObet', { align: 'center', bold: true, big: true }),
      line(`${b.code} - ${b.name}`, { align: 'center' }),
      line(rule(w)),
      line(cols('Ticket:', String(ticket.ticketNo), w), { bold: true, big: true }),
      line(cols('Serial:', ticket.payCode, w), { bold: true }),
      { qr },
    ];
    out.push({ head: { left, qr }, fallback });
    out.push(line(rule(w)));
  } else {
    out.push(line(b.header1 || 'DObet', { align: 'center', bold: true, big: true }));
    if (b.header2) out.push(line(b.header2, { align: 'center' }));
    out.push(line(`${b.code} - ${b.name}`, { align: 'center' }));
    if (b.address) out.push(line(b.address, { align: 'center' }));
    if (b.phone) out.push(line(`Tel: ${b.phone}`, { align: 'center' }));
    out.push(line(rule(w)));
    if (copy) out.push(line('*** COPIA ***', { align: 'center', bold: true }));
    if (ticket.ticketNo) out.push(line(cols('Ticket:', String(ticket.ticketNo), w), { bold: true, big: true }));
    else out.push(line(`Ticket: ${ticket.serial}`, { bold: true }));
  }
  out.push(line(`Fecha: ${ticket.printedAt}`));
  out.push(line(`Terminal: ${boot.terminal.terminalNo}  Cajero: ${boot.terminal.cashier}`));
  out.push(line(rule(w)));

  // Ticket corto: cada lotería sale con sus siglas. La misma jugada (mismo número y monto)
  // en varias loterías sale UNA vez, con las siglas una al lado de la otra: "LK - N - LE".
  const abbrOf = lotteryAbbr(boot);
  const same = new Map(); // tipo|número|monto → { p, lots[] }
  const sp = new Map();   // Super Palé: aparte, por su pareja de loterías
  for (const p of ticket.plays) {
    if (p.lottery2Id) {
      const k = `${p.lotteryId}+${p.lottery2Id}`;
      if (!sp.has(k)) sp.set(k, { name: `${abbrOf(p.lotteryId)} + ${abbrOf(p.lottery2Id)}`, plays: [] });
      sp.get(k).plays.push(p);
      continue;
    }
    // Si la misma jugada se anotó dos veces en la misma lotería, la repetida sale en su propio renglón (antes se perdía del papel y el total no cuadraba).
    const base = `${p.type}|${p.number}|${Number(p.amount)}`;
    let n = 0;
    while (same.has(`${base}#${n}`) && same.get(`${base}#${n}`).lots.includes(p.lotteryId)) n++;
    const k = `${base}#${n}`;
    if (!same.has(k)) same.set(k, { p, lots: [] });
    same.get(k).lots.push(p.lotteryId);
  }
  const sets = new Map(); // conjunto de loterías → jugadas
  for (const { p, lots } of same.values()) {
    const k = lots.join(',');
    if (!sets.has(k)) sets.set(k, { lots, plays: [] });
    sets.get(k).plays.push(p);
  }
  // Cada bloque: LOTERIAS (una por renglón) y debajo sus jugadas por tipo, cada tipo con su título centrado.
  const title = (t) => {
    const x = ` ${t} `; const left = Math.floor((w - x.length) / 2);
    return '-'.repeat(Math.max(0, left)) + x + '-'.repeat(Math.max(0, w - left - x.length));
  };
  const peso = (n) => `$ ${money(n)}`;
  const TYPE_TITLE = { quiniela: 'QUINIELAS', pale: 'PALES', tripleta: 'TRIPLETAS', super_pale: 'SUPER PALE' };
  // Un solo bloque LOTERIAS arriba: las loterías normales y, definidas con "SP - LK + LE", las parejas del Super Pale.
  const spList = [...sp.values()];
  const block = (names, plays, withSp) => {
    out.push(line(title('LOTERIAS'), { bold: true }));
    for (const n of names) out.push(line(n, { bold: true }));
    if (withSp) for (const x of spList) out.push(line(`SP - ${x.name}`, { bold: true }));
    for (const type of ['quiniela', 'pale', 'tripleta']) {
      const ps = plays.filter((p) => p.type === type);
      if (!ps.length) continue;
      out.push(line(title(TYPE_TITLE[type]), { bold: true }));
      for (const p of ps) out.push(line(cols(showNumber(p.number), peso(p.amount), w)));
    }
    if (withSp && spList.length) {
      out.push(line(title(TYPE_TITLE.super_pale), { bold: true }));
      for (const x of spList) {
        if (spList.length > 1) out.push(line(`SP - ${x.name}`)); // varias parejas: cada jugada va bajo su pareja
        for (const p of x.plays) out.push(line(cols(showNumber(p.number), peso(p.amount), w)));
      }
    }
  };
  const groups = [...sets.values()];
  if (!groups.length) groups.push({ lots: [], plays: [] }); // ticket solo de Super Pale
  groups.forEach(({ lots, plays }, i) => block(lots.map(abbrOf), plays, i === 0));
  out.push(line(rule(w)));
  out.push(line(cols('MONTO TOTAL', peso(ticket.total), w), { bold: true, big: true }));
  if (!ticket.ticketNo) {
    out.push({ barcode: ticket.serial });
  }
  out.push(line(rule(w)));
  out.push(line(b.footer || 'Revise su ticket. Gracias por su jugada.', { align: 'center' }));
  if (copy) out.push(line('COPIA: no valida para cobrar', { align: 'center', bold: true }));
  else if (ticket.ticketNo) out.push(line('Para cobrar presente este ticket con su Ticket y Serial', { align: 'center' }));
  else out.push(line('Pague solo con este ticket original', { align: 'center' }));
  return out;
}

export const SUMMARY_SECTIONS = [
  ['premios', 'Premios'], ['recargas', 'Recargas'], ['final', 'Resumen Final'],
  ['loteria', 'Resumen Por Loteria'], ['ganadores', 'Ticket Ganadores'], ['nulos', 'Ticket Nulo'], ['pagados', 'Ticket Pagados'],
];
export const SUMMARY_DEFAULT = ['premios', 'recargas', 'final', 'ganadores', 'nulos', 'pagados'];
const dmy = (iso) => iso.split('-').reverse().join('-');

/** Resumen del POS. `show` = secciones marcadas. Sirve para imprimir y para verlo en pantalla. */
export function summaryReceipt(sum, boot, w, show = SUMMARY_DEFAULT) {
  const b = boot.banca;
  const on = new Set(show);
  const out = [
    line(b.header1 || 'DObet', { align: 'center', bold: true, big: true }),
    line(`${b.code} - ${b.name}`, { align: 'center' }),
    line('RESUMEN DE VENTAS', { align: 'center', bold: true }),
    line(sum.from === sum.to ? `Fecha: ${dmy(sum.from)}` : `Desde ${dmy(sum.from)} hasta ${dmy(sum.to)}`, { align: 'center' }),
    line(`Terminal: ${boot.terminal.terminalNo}  Cajero: ${boot.terminal.cashier}`, { align: 'center' }),
  ];
  const head = (t) => { out.push(line(rule(w))); out.push(line(t, { align: 'center', bold: true })); out.push(line(rule(w))); };
  const tickets = (rows, val) => {
    if (!rows.length) { out.push(line('Ninguno', { align: 'center' })); return; }
    for (const t of rows) out.push(line(cols(t.serial, money(val(t)), w)));
    out.push(line(cols(`Cantidad: ${rows.length}`, money(rows.reduce((s, t) => s + val(t), 0)), w), { bold: true }));
  };

  if (on.has('premios')) {
    head('Premios');
    out.push(line(cols('Tickets ganadores', String(sum.prizes.winners), w)));
    out.push(line(cols('Premios', money(sum.prizes.won), w)));
    out.push(line(cols('Pagados', money(sum.prizes.paid), w)));
    out.push(line(cols('Pendientes de pago', money(sum.prizes.pending), w), { bold: true }));
  }
  if (on.has('recargas')) {
    head('Recargas');
    if (!sum.recharges.length) out.push(line('Ninguna', { align: 'center' }));
    for (const r of sum.recharges) out.push(line(cols(`${r.operator} (${r.count})`, money(r.amount), w)));
    if (sum.recharges.length) out.push(line(cols('Total', money(sum.final.recharges), w), { bold: true }));
  }
  if (on.has('final')) {
    const f = sum.final;
    head('Resumen Final');
    out.push(line(cols('Ventas', money(f.sales), w)));
    out.push(line(cols('Premios', money(f.prizes), w)));
    out.push(line(cols('Comision', money(f.commission), w)));
    out.push(line(cols('Balance', money(f.balance), w)));
    out.push(line(cols('Recargas', money(f.recharges), w)));
    out.push(line(rule(w)));
    out.push(line(cols('Total', money(f.total), w), { bold: true, big: true }));
  }
  if (on.has('loteria')) {
    head('Resumen Por Loteria');
    if (!sum.byLottery.length) out.push(line('Sin ventas', { align: 'center' }));
    for (const l of sum.byLottery) {
      out.push(line(l.lottery.toUpperCase(), { bold: true }));
      out.push(line(cols(' Ventas', money(l.sales), w)));
      out.push(line(cols(' Premios', money(l.prizes), w)));
      out.push(line(cols(' Comision', money(l.commission), w)));
      out.push(line(cols(' Balance', money(l.balance), w)));
    }
  }
  if (on.has('ganadores')) { head('Ticket Ganadores'); tickets(sum.winners, (t) => t.prize); }
  if (on.has('nulos')) { head('Ticket Nulo'); tickets(sum.voided, (t) => t.total); }
  if (on.has('pagados')) { head('Ticket Pagados'); tickets(sum.paid, (t) => t.prize); }
  out.push(line(rule(w)));
  return out;
}

/** Comprobante de Entrega de Cuadre con el balance de la banca */
export function cuadreReceipt(mv, cu, boot, w, { copy = false } = {}) {
  const b = boot.banca;
  const dmy = (iso) => (iso ? String(iso).slice(0, 10).split('-').reverse().join('-') : '-');
  return [
    line(b.header1 || 'DObet', { align: 'center', bold: true, big: true }),
    line(`${b.code} - ${b.name}`, { align: 'center' }),
    line('ENTREGA DE CUADRE', { align: 'center', bold: true }),
    ...(copy ? [line('*** COPIA ***', { align: 'center', bold: true })] : []),
    line(rule(w)),
    line(cols('No.', mv.id, w)),
    line(cols('Fecha', mv.at, w)),
    line(cols('Ultimo cuadre', dmy(cu.lastCuadre), w)),
    line(cols('Terminal', `${boot.terminal.terminalNo} (${boot.terminal.cashier})`, w)),
    line(cols('Mensajero', mv.collector, w)),
    line(rule(w)),
    line(cols('Balance Anterior', money(cu.prev), w)),
    line(cols('Monto en Caja', money(mv.amount), w), { bold: true, big: true }),
    line(cols('Diferencia', money(Math.round((cu.prev - mv.amount) * 100) / 100), w), { bold: true }),
    line(rule(w)),
    line(''), line(''),
    line('____________________', { align: 'center' }),
    line('Firma del mensajero', { align: 'center' }),
  ];
}

/** Comprobante de Recibir Efectivo / Gasto */
export function moveReceipt(mv, boot, w) {
  const b = boot.banca;
  const out = [
    line(b.header1 || 'DObet', { align: 'center', bold: true, big: true }),
    line(`${b.code} - ${b.name}`, { align: 'center' }),
    line(mv.title.toUpperCase(), { align: 'center', bold: true }),
    line(rule(w)),
    line(cols('No.', mv.id, w)),
    line(cols('Fecha', mv.at, w)),
    line(cols('Terminal', `${boot.terminal.terminalNo} (${boot.terminal.cashier})`, w)),
  ];
  if (mv.collector) out.push(line(cols(mv.kind === 'gasto' ? 'Autorizado por' : 'Mensajero', mv.collector, w)));
  if (mv.note) out.push(line(`${mv.kind === 'gasto' ? 'Concepto' : 'Nota'}: ${mv.note}`));
  out.push(line(rule(w)));
  if (mv.kind === 'entrega') {
    out.push(line('Esta sucursal ha recibido', { align: 'center', bold: true }));
    out.push(line(`RD$ ${money(mv.amount)}`, { align: 'center', bold: true, big: true }));
  } else {
    out.push(line(cols('MONTO RD$', money(mv.amount), w), { bold: true, big: true }));
  }
  out.push(line(''));
  out.push(line(''));
  out.push(line('____________________', { align: 'center' }));
  out.push(line(mv.kind === 'gasto' ? 'Firma' : 'Firma del mensajero', { align: 'center' }));
  return out;
}

export function rechargeReceipt(rc, boot, w) {
  const b = boot.banca;
  return [
    line(b.header1 || 'DObet', { align: 'center', bold: true, big: true }),
    line(`${b.code} - ${b.name}`, { align: 'center' }),
    line('RECARGA', { align: 'center', bold: true }),
    line(rule(w)),
    line(cols('Recarga No.', String(rc.id), w)),
    line(cols('Fecha', rc.printedAt, w)),
    line(cols('Compania', rc.operator, w)),
    line(cols('Telefono', rc.phone.replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3'), w)),
    line(rule(w)),
    line(cols('MONTO RD$', money(rc.amount), w), { bold: true, big: true }),
    line(cols('Estatus', rc.statusLabel, w)),
    line(rule(w)),
    line('Conserve este recibo.', { align: 'center' }),
  ];
}

export function testReceipt(label, w) {
  return [
    line('DObet', { align: 'center', bold: true, big: true }),
    line('Prueba de impresion', { align: 'center' }),
    line(label, { align: 'center' }),
    line(rule(w)),
    line(cols('Quiniela 25', '10.00', w)),
    line(cols('Pale 25-48', '5.00', w)),
    line(rule(w)),
    line('Acentos: a e i o u n', { align: 'center' }),
    { qr: 'DOBET:1000:123456ABC' },
    { text: 'Prueba de QR', align: 'center' },
  ];
}

// ------------------------------------------------------------------ Bluetooth ESC/POS
async function ensureBluetooth(address) {
  if (await CapacitorThermalPrinter.isConnected().catch(() => false)) return;
  if (!address) throw new Error('Configure la impresora en ⚙ Configuración (pantalla de entrada).');
  const dev = await CapacitorThermalPrinter.connect({ address });
  if (!dev) throw new Error('No se pudo conectar con la impresora. Verifique que esté encendida.');
}

// La librería arma el texto con comandos propios que algunas impresoras (la Sunmi interna) no entienden:
// salían "9" al inicio de cada línea, renglones cortados y el QR doble. Por eso armamos nosotros los
// comandos ESC/POS estándar y se mandan tal cual con raw (como lista de números: en Android 7 no
// existe el Base64 que usa la librería para el otro formato).
const ThermalNative = registerPlugin('CapacitorThermalPrinter');
const ESC = 27; const GS = 29;
const bytesOf = (str) => { const out = []; for (let i = 0; i < str.length; i++) out.push(str.charCodeAt(i) & 0xff); return out; };
const ALIGN = { left: 0, center: 1, right: 2 };

function qrBytes(data) {
  const d = bytesOf(data); const len = d.length + 3;
  return [
    GS, 40, 107, 4, 0, 49, 65, 50, 0, // modelo 2
    GS, 40, 107, 3, 0, 49, 67, 6, // tamaño del punto
    GS, 40, 107, 3, 0, 49, 69, 49, // corrección de errores M
    GS, 40, 107, len & 0xff, len >> 8, 49, 80, 48, ...d, // guardar
    GS, 40, 107, 3, 0, 49, 81, 48, // imprimir (una sola vez)
  ];
}
function barcodeBytes(data) {
  const d = bytesOf(`{B${data}`);
  return [GS, 104, 70, GS, 119, 2, GS, 72, 0, GS, 107, 73, d.length, ...d];
}

// ------------------------------------------------------------------ cabecera con QR (imagen)
/** Dibuja la cabecera: texto a la izquierda y QR a la derecha. Devuelve un canvas en blanco y negro. */
export function headCanvas(head, px = 384) {
  const q = qrcode(0, 'M'); q.addData(head.qr); q.make();
  const n = q.getModuleCount();
  const cell = Math.max(3, Math.floor((px === 576 ? 190 : 150) / (n + 2)));
  const qs = cell * (n + 2);
  const gap = 10; const lw = px - qs - gap;
  const rows = head.left.map((r) => ({ ...r, size: r.big ? 30 : 20 }));
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  // achicar la letra de cada renglón hasta que quepa en su columna
  for (const r of rows) {
    for (;;) {
      ctx.font = `${r.bold ? 'bold ' : ''}${r.size}px sans-serif`;
      if (ctx.measureText(r.text).width <= lw || r.size <= 12) break;
      r.size -= 1;
    }
  }
  const textH = rows.reduce((h, r) => h + Math.round(r.size * 1.25), 0);
  c.width = px; c.height = Math.max(textH, qs) + 4;
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.fillStyle = '#000'; ctx.textBaseline = 'top';
  let y = Math.max(0, Math.floor((c.height - textH) / 2));
  for (const r of rows) {
    ctx.font = `${r.bold ? 'bold ' : ''}${r.size}px sans-serif`;
    ctx.fillText(r.text, 0, y);
    y += Math.round(r.size * 1.25);
  }
  const qx = px - qs; const qy = Math.floor((c.height - qs) / 2);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    if (q.isDark(i, j)) ctx.fillRect(qx + (j + 1) * cell, qy + (i + 1) * cell, cell, cell);
  }
  return c;
}

/** Imagen → comando ESC/POS de imagen (GS v 0). */
function rasterBytes(c) {
  const { width: w, height: h } = c;
  const px = c.getContext('2d').getImageData(0, 0, w, h).data;
  const bw = Math.ceil(w / 8);
  const out = [GS, 118, 48, 0, bw & 0xff, bw >> 8, h & 0xff, h >> 8];
  for (let y = 0; y < h; y++) {
    for (let x8 = 0; x8 < bw; x8++) {
      let byte = 0;
      for (let b = 0; b < 8; b++) {
        const x = x8 * 8 + b;
        if (x < w) { const i = (y * w + x) * 4; if (px[i] + px[i + 1] + px[i + 2] < 384) byte |= 0x80 >> b; }
      }
      out.push(byte);
    }
  }
  return out;
}

export function escposBytes(lines, { cut = false, px = 384 } = {}) {
  const out = [ESC, 64, ESC, 32, 0, ESC, 50]; // iniciar, sin espacio extra entre letras, interlineado normal
  for (const l of lines) {
    if (l.head) {
      let img = null;
      try { img = rasterBytes(headCanvas(l.head, px)); } catch { img = null; }
      if (img) { out.push(ESC, 97, 0, ...img); continue; }
      out.push(...escposBytes(l.fallback, { px }).slice(7, -11));
      continue;
    }
    if (l.qr || l.barcode) {
      out.push(ESC, 97, 1, ...(l.qr ? qrBytes(l.qr) : barcodeBytes(l.barcode)), 10);
      continue;
    }
    out.push(ESC, 97, ALIGN[l.align] || 0, ESC, 69, l.bold ? 1 : 0, GS, 33, l.big ? 1 : 0);
    out.push(...bytesOf(ascii(l.text)), 10);
  }
  out.push(ESC, 69, 0, GS, 33, 0, ESC, 97, 0, 10, 10);
  if (cut) out.push(GS, 86, 66, 0);
  return out;
}

async function printBluetooth(lines, { address, cut }) {
  await ensureBluetooth(address);
  await ThermalNative.begin();
  await ThermalNative.raw({ data: escposBytes(lines, { cut, px: cut ? 576 : 384 }) });
  await ThermalNative.write();
}

// ------------------------------------------------------------------ Sunmi (impresora interna)
let sunmiBound = false;
async function printSunmi(lines) {
  if (!sunmiBound) {
    await withTimeout(SunmiPrinter.bindService(), 6000,
      'La impresora Sunmi no respondió. Elija "Sunmi integrada (Bluetooth)" en Tipo.');
    sunmiBound = true;
  }
  await SunmiPrinter.printerInit().catch(() => {});
  await SunmiPrinter.enterPrinterBuffer({ clean: true });
  try {
    for (const l0 of lines) {
      if (l0.head) {
        let ok = false;
        try {
          const b64 = headCanvas(l0.head, 384).toDataURL('image/png').split(',')[1];
          await SunmiPrinter.setAlignment({ alignment: 'left' });
          await SunmiPrinter.printBitmap({ bitmap: b64 });
          await SunmiPrinter.printText({ text: '\n' });
          ok = true;
        } catch { ok = false; }
        if (ok) continue;
      }
      for (const l of (l0.head ? l0.fallback : [l0])) {
      if (l.qr) {
        await SunmiPrinter.setAlignment({ alignment: 'center' });
        await SunmiPrinter.printQRCode({ content: l.qr, size: 8, error_correction: 1 });
        await SunmiPrinter.printText({ text: '\n' });
        continue;
      }
      if (l.barcode) {
        await SunmiPrinter.setAlignment({ alignment: 'center' });
        await SunmiPrinter.printBarCode({
          content: l.barcode, symbology: BarcodeSymbologyEnum.CODE_128, height: 70, width: 2,
          text_position: BarcodeTextPositionEnum.NO_TEXT,
        });
        await SunmiPrinter.printText({ text: '\n' });
        continue;
      }
      await SunmiPrinter.setAlignment({ alignment: l.align || 'left' });
      await SunmiPrinter.setBold({ enable: !!l.bold });
      await SunmiPrinter.setFontSize({ size: l.big ? 30 : 24 });
      await SunmiPrinter.printText({ text: `${ascii(l.text)}\n` });
      }
    }
    await SunmiPrinter.setBold({ enable: false });
    await SunmiPrinter.setFontSize({ size: 24 });
    await SunmiPrinter.lineWrap({ lines: 3 });
  } finally {
    await SunmiPrinter.exitPrinterBuffer({ commit: true });
  }
}

// ------------------------------------------------------------------ API pública
/** settings: { type: 'sunmi_bt'|'sunmi'|'bt58'|'bt80', address?: string } */
export async function printLines(lines, settings) {
  const noAnswer = 'La impresora no respondió. Verifique que esté encendida y con papel.';
  if (settings.type === 'sunmi') return withTimeout(printSunmi(lines), 20000, noAnswer);
  if (settings.type === 'sunmi_bt') return withTimeout(printBluetooth(lines, { address: SUNMI_INNER.address, cut: false }), 20000, noAnswer);
  return withTimeout(printBluetooth(lines, { address: settings.address, cut: settings.type === 'bt80' }), 20000, noAnswer);
}

export async function scanBluetooth(onDevices, ms = 9000) {
  const seen = new Map();
  const handle = await CapacitorThermalPrinter.addListener('discoverDevices', (d) => {
    for (const x of d.devices || []) seen.set(x.address, x);
    onDevices([...seen.values()]);
  });
  try {
    await CapacitorThermalPrinter.startScan();
    await new Promise((r) => setTimeout(r, ms));
  } finally {
    await CapacitorThermalPrinter.stopScan().catch(() => {});
    handle.remove();
  }
  return [...seen.values()];
}

export async function connectBluetooth(address) {
  const dev = await CapacitorThermalPrinter.connect({ address });
  if (!dev) throw new Error('No se pudo conectar con la impresora seleccionada.');
  return dev;
}
