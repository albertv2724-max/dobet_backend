import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const bad = (msg) => new HttpError(400, msg);
export const unauthorized = (msg = 'No autorizado') => new HttpError(401, msg);
export const forbidden = (msg = 'Acceso denegado') => new HttpError(403, msg);
export const notFound = (msg = 'No encontrado') => new HttpError(404, msg);

/** Envuelve un handler async para que los errores lleguen al middleware de errores. */
export const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function randomDigits(n) {
  let s = '';
  for (let i = 0; i < n; i++) s += crypto.randomInt(0, 10);
  return s;
}

const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sin 0/O/1/I
export function genPairCode() {
  const part = () => Array.from({ length: 4 }, () => PAIR_ALPHABET[crypto.randomInt(0, PAIR_ALPHABET.length)]).join('');
  return `DOBET-${part()}-${part()}`;
}

export const hash = (plain) => bcrypt.hash(String(plain), 10);
export const verify = (plain, hashed) => bcrypt.compare(String(plain), hashed);

export function str(v, name, { min = 1, max = 200, required = true } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw bad(`Falta el campo: ${name}`);
    return null;
  }
  if (typeof v === 'object') throw bad(`Campo inválido: ${name}`); // ni listas ni objetos donde va un texto
  const s = String(v).trim();
  if (s.length < min || s.length > max) throw bad(`Campo inválido: ${name}`);
  return s;
}

export function num(v, name, { min = 0, max = 1e12, required = true, def = null } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required && def === null) throw bad(`Falta el campo: ${name}`);
    return def;
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`Campo inválido: ${name}`);
  return n;
}

export function bool(v, def = true) {
  if (v === undefined || v === null) return def;
  return v === true || v === 'true' || v === 1 || v === '1';
}

export function isoDate(v, name = 'fecha') {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))) throw bad(`${name} inválida (use AAAA-MM-DD)`);
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw bad(`${name} inválida`);
  return v;
}

export function digits(v, name, lengths) {
  const s = String(v ?? '');
  if (!/^\d+$/.test(s) || !lengths.includes(s.length)) throw bad(`${name} inválido`);
  return s;
}

export function twoDigits(v, name) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v);
  if (!/^\d{1,2}$/.test(s)) throw bad(`${name} debe ser un número de 2 dígitos`);
  return s.padStart(2, '0');
}

export function playTypeOf(number) {
  return { 2: 'quiniela', 4: 'pale', 6: 'tripleta' }[number.length];
}

/** Estado de conexión de una terminal según su último ping (minutos). */
export function pingStatus(lastPing, now = Date.now()) {
  if (!lastPing) return { color: 'azul', minutes: null };
  const mins = Math.floor((now - new Date(lastPing).getTime()) / 60000);
  if (mins < 15) return { color: 'verde', minutes: mins };
  if (mins === 15) return { color: 'naranja', minutes: mins };
  return { color: 'rojo', minutes: mins };
}

const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** Revisa una estructura JSON: profundidad, largo de textos, caracteres nulos y llaves peligrosas. */
function checkTree(v, depth = 0) {
  if (depth > 8) throw bad('Datos demasiado anidados');
  if (typeof v === 'string') {
    if (v.length > 10000) throw bad('Texto demasiado largo');
    if (v.includes('\u0000')) throw bad('Caracteres no permitidos');
  } else if (Array.isArray(v)) {
    if (v.length > 6000) throw bad('Lista demasiado grande'); // el ticket admite hasta 5000 jugadas
    for (const x of v) checkTree(x, depth + 1);
  } else if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) {
      if (BAD_KEYS.has(k) || k.includes('\u0000')) throw bad('Datos no permitidos');
      checkTree(v[k], depth + 1);
    }
  }
}

/** Middleware: valida la forma de todo lo que manda el usuario (cuerpo y parámetros de la URL) antes de llegar a las rutas. */
export function guardInput(req, _res, next) {
  try {
    if (req.body !== undefined && req.body !== null) {
      if (typeof req.body !== 'object' || Array.isArray(req.body)) throw bad('El cuerpo debe ser un objeto JSON');
      checkTree(req.body);
    }
    checkTree(req.query);
    next();
  } catch (e) { next(e); }
}
