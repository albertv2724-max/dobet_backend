import { CapacitorThermalPrinter } from 'capacitor-thermal-printer';
import {
  SunmiPrinter, BarcodeSymbologyEnum, BarcodeTextPositionEnum,
} from '@kduma-autoid/capacitor-sunmi-printer';
import { money } from './util.js';

/** Caracteres por línea según el tipo de impresora. */
export const WIDTH = { bt58: 32, bt80: 48, sunmi: 32 };
export const PRINTER_LABELS = {
  bt58: 'Bluetooth 58 mm',
  bt80: 'Bluetooth 80 mm',
  sunmi: 'Sunmi (impresora integrada)',
};

// Las impresoras térmicas suelen imprimir mal las tildes: se normaliza a ASCII.
const ascii = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7E]/g, '?');

const line = (text, o = {}) => ({ text, ...o });
const cols = (left, right, w) => {
  const l = ascii(left); const r = ascii(right);
  const gap = Math.max(1, w - l.length - r.length);
  return l + ' '.repeat(gap) + r;
};
const rule = (w) => '-'.repeat(w);

const TYPE_LABEL = { quiniela: 'Quiniela', pale: 'Pale', tripleta: 'Tripleta' };
const showNumber = (n) => n.match(/../g).join('-');

// ------------------------------------------------------------------ recibos (modelo neutro)
export function ticketReceipt(ticket, boot, w, { copy = false } = {}) {
  const b = boot.banca;
  const out = [];
  out.push(line(b.header1 || 'DObet', { align: 'center', bold: true, big: true }));
  if (b.header2) out.push(line(b.header2, { align: 'center' }));
  out.push(line(`${b.code} - ${b.name}`, { align: 'center' }));
  if (b.address) out.push(line(b.address, { align: 'center' }));
  if (b.phone) out.push(line(`Tel: ${b.phone}`, { align: 'center' }));
  out.push(line(rule(w)));
  if (copy) out.push(line('*** COPIA ***', { align: 'center', bold: true }));
  out.push(line(`Ticket: ${ticket.serial}`, { bold: true }));
  out.push(line(`Fecha: ${ticket.printedAt}`));
  out.push(line(`Terminal: ${boot.terminal.terminalNo}  Cajero: ${boot.terminal.cashier}`));
  out.push(line(rule(w)));

  const byLottery = new Map();
  for (const p of ticket.plays) {
    if (!byLottery.has(p.lotteryId)) byLottery.set(p.lotteryId, { name: p.lottery, plays: [] });
    byLottery.get(p.lotteryId).plays.push(p);
  }
  for (const { name, plays } of byLottery.values()) {
    out.push(line(name.toUpperCase(), { bold: true }));
    for (const p of plays) {
      out.push(line(cols(`${TYPE_LABEL[p.type]} ${showNumber(p.number)}`, money(p.amount), w)));
    }
  }
  out.push(line(rule(w)));
  out.push(line(cols('TOTAL RD$', money(ticket.total), w), { bold: true, big: true }));
  out.push({ barcode: ticket.serial });
  out.push(line(b.footer || 'Revise su ticket. Gracias por su jugada.', { align: 'center' }));
  out.push(line('Pague solo con este ticket original', { align: 'center' }));
  return out;
}

export function summaryReceipt(sum, boot, w) {
  const b = boot.banca;
  return [
    line(b.header1 || 'DObet', { align: 'center', bold: true, big: true }),
    line(`${b.code} - ${b.name}`, { align: 'center' }),
    line('CIERRE / RESUMEN DEL DIA', { align: 'center', bold: true }),
    line(`Fecha: ${sum.date}  Terminal: ${boot.terminal.terminalNo}`),
    line(rule(w)),
    line(cols('Tickets vendidos', String(sum.tickets), w)),
    line(cols('Ventas RD$', money(sum.sales), w), { bold: true }),
    line(cols('Anulados', String(sum.voids), w)),
    line(cols('Monto anulado', money(sum.voidAmount), w)),
    line(rule(w)),
    line(cols('Premios pagados', String(sum.paidCount), w)),
    line(cols('Total pagado RD$', money(sum.paidPrizes), w), { bold: true }),
    line(rule(w)),
    line(cols('NETO RD$', money(sum.sales - sum.paidPrizes), w), { bold: true, big: true }),
  ];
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
    { barcode: '0010000123-4821' },
  ];
}

// ------------------------------------------------------------------ Bluetooth ESC/POS
async function ensureBluetooth(address) {
  if (await CapacitorThermalPrinter.isConnected().catch(() => false)) return;
  if (!address) throw new Error('Configure la impresora en Ajustes (Bluetooth).');
  const dev = await CapacitorThermalPrinter.connect({ address });
  if (!dev) throw new Error('No se pudo conectar con la impresora. Verifique que esté encendida.');
}

async function printBluetooth(lines, { address, cut }) {
  await ensureBluetooth(address);

  // Texto
  let b = CapacitorThermalPrinter.begin();
  const barcodes = [];
  for (const l of lines) {
    if (l.barcode) { barcodes.push(l.barcode); continue; }
    b = b.align(l.align || 'left').bold(!!l.bold).doubleWidth(false).doubleHeight(!!l.big).text(`${ascii(l.text)}\n`);
  }
  b = b.clearFormatting();
  if (!barcodes.length) b = b.text('\n\n\n');
  if (!barcodes.length && cut) b = b.cutPaper();
  await b.write();

  // Código de barras (si el modelo no lo soporta, el ticket de texto ya salió completo)
  if (barcodes.length) {
    try {
      let c = CapacitorThermalPrinter.begin().align('center');
      for (const code of barcodes) c = c.barcode('CODE128', code).text('\n');
      await c.clearFormatting().text('\n\n\n').write();
    } catch {
      await CapacitorThermalPrinter.begin().text('\n\n\n').write().catch(() => {});
    }
    if (cut) await CapacitorThermalPrinter.begin().cutPaper().write().catch(() => {});
  }
}

// ------------------------------------------------------------------ Sunmi (impresora interna)
let sunmiBound = false;
async function printSunmi(lines) {
  if (!sunmiBound) {
    await SunmiPrinter.bindService();
    sunmiBound = true;
  }
  await SunmiPrinter.printerInit().catch(() => {});
  await SunmiPrinter.enterPrinterBuffer({ clean: true });
  try {
    for (const l of lines) {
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
    await SunmiPrinter.setBold({ enable: false });
    await SunmiPrinter.setFontSize({ size: 24 });
    await SunmiPrinter.lineWrap({ lines: 3 });
  } finally {
    await SunmiPrinter.exitPrinterBuffer({ commit: true });
  }
}

// ------------------------------------------------------------------ API pública
/** settings: { type: 'bt58'|'bt80'|'sunmi', address?: string } */
export async function printLines(lines, settings) {
  if (settings.type === 'sunmi') return printSunmi(lines);
  return printBluetooth(lines, { address: settings.address, cut: settings.type === 'bt80' });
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
