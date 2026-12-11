// Código de Validación del teléfono: se calcula igual en la app y en el servidor a partir del ID del dispositivo.
// Formato XXXX-XXXX sin letras que se confunden (0/O, 1/I/L).
import crypto from 'node:crypto';

const ALPHA = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export function deviceCode(deviceId) {
  const h = crypto.createHash('sha256').update(`dobet-dispositivo:${deviceId}`).digest();
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHA[h[i] % ALPHA.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
export const normCode = (c) => String(c || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^(.{4})(.{4})$/, '$1-$2');
