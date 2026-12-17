import { Preferences } from '@capacitor/preferences';
import { Device } from '@capacitor/device';
import { uuid } from './util.js';

// ---- almacenamiento local (SharedPreferences en Android) ----
export async function getPref(key, def = null) {
  const { value } = await Preferences.get({ key });
  if (value === null || value === undefined) return def;
  try { return JSON.parse(value); } catch { return def; }
}
export const setPref = (key, value) => Preferences.set({ key, value: JSON.stringify(value) });
export const delPref = (key) => Preferences.remove({ key });

/** ID del dispositivo (Android ID). El administrador lo enlaza a la terminal con el Código de Validación. */
export async function getDeviceId() {
  try {
    const { identifier } = await Device.getId();
    if (identifier) return identifier;
  } catch { /* sin plugin nativo (pruebas en navegador) */ }
  let id = await getPref('webDeviceId');
  if (!id) { id = `web-${uuid()}`; await setPref('webDeviceId', id); }
  return id;
}

// ---- cliente HTTP ----
export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

let baseUrl = '';
let fallbackUrl = ''; // dirección de respaldo: si la principal no se alcanza, se prueba esta
let token = '';
let onAuthLost = () => {};

export function configureApi({ url, fallback, tok, authLost }) {
  if (url !== undefined) baseUrl = url.replace(/\/+$/, '');
  if (fallback !== undefined) fallbackUrl = fallback.replace(/\/+$/, '');
  if (tok !== undefined) token = tok;
  if (authLost) onAuthLost = authLost;
}

export function normalizeUrl(input) {
  const url = String(input || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+/i.test(url)) {
    throw new ApiError(0, 'La dirección del servidor debe empezar con https://');
  }
  return url;
}

export async function call(method, path, body, opts = {}) {
  try {
    return await callOnce(method, path, body, opts);
  } catch (e) {
    // Sin conexión con la dirección principal (ej. el dominio aún no resuelve): probar la de respaldo y quedarse con la que sirva
    if (e instanceof ApiError && e.status === 0 && !e.timeout && fallbackUrl && fallbackUrl !== baseUrl) {
      const prev = baseUrl; const alt = fallbackUrl;
      baseUrl = alt; fallbackUrl = prev;
      try { return await callOnce(method, path, body, opts); } catch (e2) { baseUrl = prev; fallbackUrl = alt; throw e2; }
    }
    throw e;
  }
}

async function callOnce(method, path, body, { auth = true, timeout = 15000 } = {}) {
  // AbortController no existe en el navegador viejo de las POS (Android 7): ahí el límite de tiempo va con Promise.race
  // eslint-disable-next-line compat/compat -- solo se usa si existe
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  let timer;
  const late = new Promise((_, rej) => {
    timer = setTimeout(() => { if (ctrl) ctrl.abort(); const e = new Error('timeout'); e.name = 'AbortError'; rej(e); }, timeout);
  });
  let res;
  try {
    res = await Promise.race([late, fetch(baseUrl + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(auth && token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      ...(ctrl ? { signal: ctrl.signal } : {}),
    })]);
  } catch (e) {
    const err = new ApiError(0, e.name === 'AbortError' ? 'La conexión tardó demasiado' : 'Sin conexión con el servidor');
    err.timeout = e.name === 'AbortError'; // tardó (servidor lento) ≠ no hay red
    throw err;
  } finally {
    clearTimeout(timer);
  }

  let data = {};
  try { data = await res.json(); } catch { /* respuesta sin cuerpo */ }

  if (!res.ok) {
    const msg = data.error || `Error ${res.status}`;
    // Sesión vencida o terminal/cobrador desactivado: volver al acceso
    if (auth && (res.status === 401 || (res.status === 403 && /^(Terminal|Cobrador) /.test(msg)))) {
      onAuthLost(msg);
    }
    throw new ApiError(res.status, msg);
  }
  return data;
}

export const get = (path, opts) => call('GET', path, undefined, opts);
export const post = (path, body, opts) => call('POST', path, body || {}, opts);
