// Límites de peticiones: por dirección, por usuario+dirección y por intento de acceso (usuario+dirección).
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';

const env = (name, def) => () => Number(process.env[name]) || def; // se lee en cada petición (permite ajustar y probar)
const base = { standardHeaders: true, legacyHeaders: false };

/** Todo el tráfico de la API desde una misma dirección. */
export const ipLimiter = rateLimit({
  ...base, windowMs: 60 * 1000, limit: env('API_IP_LIMIT', 600),
  keyGenerator: (req) => req.ip,
  message: { error: 'Demasiadas peticiones. Espere un momento.' },
});

/** Cada usuario con sesión (terminal, cobrador o admin) desde cada dirección. La firma del token se comprueba más adelante. */
export const userLimiter = rateLimit({
  ...base, windowMs: 60 * 1000, limit: env('API_USER_LIMIT', 240),
  keyGenerator: (req) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    const p = m ? jwt.decode(m[1]) : null; // sin verificar: solo sirve para repartir el conteo; un token falso solo gasta su propio conteo
    return p && p.sub ? `u:${p.typ}:${p.sub}|${req.ip}` : `ip:${req.ip}`;
  },
  message: { error: 'Demasiadas peticiones. Espere un momento.' },
});

/** Intentos de entrar con un mismo usuario desde una misma dirección (además del límite por dirección). */
export const loginUserLimiter = rateLimit({
  ...base, windowMs: 15 * 60 * 1000, limit: env('LOGIN_USER_LIMIT', 12),
  keyGenerator: (req) => {
    const b = req.body || {};
    const who = String(b.username || b.cashier || b.challenge || '').toLowerCase().slice(0, 60);
    return `${who}|${req.ip}`;
  },
  message: { error: 'Demasiados intentos con este usuario. Espere unos minutos.' },
});
