// Las POS (Sunmi y otras) traen Android con un navegador interno (WebView) viejo que no
// conoce funciones nuevas de JavaScript. Si falta una, la app se queda en blanco.
// Aquí se agregan las que usa la app y sus librerías. Va primero que todo.
/* eslint-disable no-extend-native */
(function (g) {
  if (typeof globalThis === 'undefined') g.globalThis = g;
})(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this);

if (!String.prototype.padStart) {
  String.prototype.padStart = function padStart(n, f = ' ') {
    const s = String(this); if (s.length >= n || !f) return s;
    const need = n - s.length; return f.repeat(Math.ceil(need / f.length)).slice(0, need) + s;
  };
}
if (!String.prototype.padEnd) {
  String.prototype.padEnd = function padEnd(n, f = ' ') {
    const s = String(this); if (s.length >= n || !f) return s;
    const need = n - s.length; return s + f.repeat(Math.ceil(need / f.length)).slice(0, need);
  };
}
if (!Object.values) Object.values = (o) => Object.keys(o).map((k) => o[k]);
if (!Object.entries) Object.entries = (o) => Object.keys(o).map((k) => [k, o[k]]);
if (!Object.fromEntries) {
  Object.fromEntries = function (it) {
    const o = {};
    for (const [k, v] of it) o[k] = v;
    return o;
  };
}
if (typeof globalThis.structuredClone !== 'function') {
  globalThis.structuredClone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
}
if (!Array.prototype.flat) {
  Object.defineProperty(Array.prototype, 'flat', {
    configurable: true, writable: true,
    value: function flat(depth = 1) {
      return depth < 1 ? this.slice() : this.reduce((a, x) => a.concat(Array.isArray(x) ? x.flat(depth - 1) : x), []);
    },
  });
}
if (!Array.prototype.flatMap) {
  Object.defineProperty(Array.prototype, 'flatMap', {
    configurable: true, writable: true,
    value: function flatMap(fn, t) { return this.map(fn, t).flat(1); },
  });
}
if (!Array.prototype.at) {
  Object.defineProperty(Array.prototype, 'at', {
    configurable: true, writable: true,
    value: function at(i) { i = Math.trunc(i) || 0; if (i < 0) i += this.length; return this[i]; },
  });
}
if (!String.prototype.replaceAll) {
  Object.defineProperty(String.prototype, 'replaceAll', {
    configurable: true, writable: true,
    value: function replaceAll(a, b) {
      return a instanceof RegExp ? this.replace(a, b) : this.split(a).join(typeof b === 'function' ? b(a) : b);
    },
  });
}
if (!String.prototype.trimEnd) String.prototype.trimEnd = String.prototype.trimRight;
if (!String.prototype.trimStart) String.prototype.trimStart = String.prototype.trimLeft;
if (!Promise.allSettled) {
  Promise.allSettled = (ps) => Promise.all([...ps].map((p) => Promise.resolve(p).then(
    (value) => ({ status: 'fulfilled', value }), (reason) => ({ status: 'rejected', reason }),
  )));
}
if (typeof Object.hasOwn !== 'function') Object.hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
if (globalThis.crypto && !globalThis.crypto.randomUUID) {
  globalThis.crypto.randomUUID = () => {
    const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
}
