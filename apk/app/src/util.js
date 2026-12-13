// Utilidades de interfaz compartidas

export const $ = (sel, root = document) => root.querySelector(sel);

/** Escapa texto para insertarlo en HTML (todo dato dinámico pasa por aquí). */
export function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function money(n) {
  return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function uuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function toast(msg, kind = '') {
  const root = $('#toast-root');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

export function openModal(html, onReady) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="back" data-act="modal-bg"><div class="sheet">${html}</div></div>`;
  root.querySelector('.back').addEventListener('click', (e) => {
    if (e.target.classList.contains('back')) closeModal();
  });
  if (onReady) onReady(root.querySelector('.sheet'));
}

export function closeModal() {
  $('#modal-root').innerHTML = '';
}

/** Confirmación propia (no usamos confirm() del navegador). */
export function confirmModal(title, text, okLabel = 'Confirmar') {
  return new Promise((resolve) => {
    openModal(`
      <h2>${esc(title)}</h2>
      <p class="muted">${esc(text)}</p>
      <div class="row" style="margin-top:14px">
        <button class="btn gray grow" id="cm-no">Cancelar</button>
        <button class="btn red grow" id="cm-yes">${esc(okLabel)}</button>
      </div>`, (sheet) => {
      sheet.querySelector('#cm-no').onclick = () => { closeModal(); resolve(false); };
      sheet.querySelector('#cm-yes').onclick = () => { closeModal(); resolve(true); };
    });
  });
}

export function busy(btn, on, label) {
  if (!btn) return;
  if (on) { btn.dataset.label = btn.textContent; btn.disabled = true; if (label) btn.textContent = label; }
  else { btn.disabled = false; if (btn.dataset.label) btn.textContent = btn.dataset.label; }
}

export const TZ = 'America/Santo_Domingo';

/** Hora de República Dominicana a partir del reloj del servidor. */
// República Dominicana es UTC-4 todo el año (no cambia la hora). Se calcula a mano porque
// Intl.formatToParts no existe en el navegador viejo de las POS.
export function drParts(ms) {
  const d = new Date(ms - 4 * 3600 * 1000);
  const two = (n) => String(n).padStart(2, '0');
  return { hh: two(d.getUTCHours()), mm: two(d.getUTCMinutes()), ss: two(d.getUTCSeconds()) };
}

export function fmt12(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
