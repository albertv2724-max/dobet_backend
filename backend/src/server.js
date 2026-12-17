import 'dotenv/config';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { q } from './db.js';
import { HttpError, guardInput } from './util.js';
import { ipLimiter, userLimiter } from './limits.js';
import { realIpMiddleware } from './realip.js';
import posRoutes from './routes/pos.js';
import collectorRoutes from './routes/collector.js';
import adminRoutes from './routes/admin.js';
import { startResultsWorker } from './results-reader.js';
import { whatsappRouter } from './whatsapp.js';

export function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  // Detrás del proxy de Render: sin esto todos los clientes parecen la misma IP y los límites de
  // intentos (login) se comparten entre todos. TRUST_PROXY=0 lo apaga.
  if (process.env.TRUST_PROXY === '1' || (process.env.RENDER && process.env.TRUST_PROXY !== '0')) app.set('trust proxy', 1);

  app.use(realIpMiddleware); // IP real del usuario si el tráfico viene de Cloudflare
  app.use(helmet());

  // CORS: solo estos orígenes pueden llamar a la API desde un navegador o la app.
  //  - La app Android (Capacitor, androidScheme https) llega desde https://localhost.
  //  - El panel (/panel) lo sirve esta misma API: es el mismo origen y no necesita CORS.
  //  - Otros sitios: CORS_ORIGINS (lista separada por comas). En producción no se aceptan los orígenes de desarrollo.
  const prod = !!process.env.RENDER || process.env.NODE_ENV === 'production';
  const allowed = new Set([
    'https://localhost',
    ...(prod ? [] : ['http://localhost', 'capacitor://localhost']),
    ...(process.env.CORS_ORIGINS || '').split(',').map((x) => x.trim().replace(/\/$/, '')).filter(Boolean),
  ]);
  app.use(cors({
    origin: (origin, cb) => cb(null, !origin || allowed.has(origin)), // sin origen = app nativa, curl o mismo sitio
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: false, // la sesión viaja en el encabezado Authorization, nunca en cookies
    maxAge: 600,
  }));
  // WhatsApp necesita el cuerpo sin procesar para comprobar la firma de Meta
  app.use('/api/whatsapp', express.raw({ type: '*/*', limit: '200kb' }), whatsappRouter());
  // Un ticket con miles de combinaciones (GP/GT) pesa más de 100 kb: solo la venta y su consulta aceptan más.
  app.use(['/api/pos/tickets', '/api/pos/tickets/check'], express.json({ limit: '2mb' }));
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/pos', ipLimiter, userLimiter);
  app.use('/api/collector', ipLimiter, userLimiter);
  app.use('/api/admin', ipLimiter, userLimiter);
  app.use(guardInput); // forma y límites de todo lo que escribe el usuario

  app.get('/api/health', async (_req, res) => {
    try {
      await q('select 1');
      res.json({ ok: true, env: process.env.DOBET_ENV || 'produccion', time: new Date().toISOString() });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  // Panel de administración (página estática servida por la misma API: sin problemas de CORS)
  const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
  app.use('/admin', express.static(pub, { index: 'index.html', maxAge: 0 }));

  // Panel completo (la página del usuario). Usa scripts en línea y CDNs, por eso lleva su propia política CSP,
  // pero solo permite conectarse a este mismo servidor.
  const panelDir = path.join(pub, '..', 'panel');
  app.use('/panel', (_req, res, next) => {
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.tailwindcss.com https://cdn.jsdelivr.net",
      "script-src-attr 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com",
      'font-src https://fonts.gstatic.com https://cdnjs.cloudflare.com data:',
      "img-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'",
    ].join('; '));
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use('/panel', express.static(panelDir, { index: 'index.html', maxAge: 0 }));
  app.get('/', (_req, res) => res.redirect('/panel/'));

  app.use('/api/pos', posRoutes);
  // La app de cobrador se quitó del POS: su API queda apagada salvo que se active con COLLECTOR_API=on
  if (String(process.env.COLLECTOR_API || '').toLowerCase() === 'on') app.use('/api/collector', collectorRoutes);
  app.use('/api/admin', adminRoutes);

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Ruta no encontrada' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido' });
    if (err?.code === '23505') return res.status(409).json({ error: 'Ya existe un registro con esos datos' });
    if (err?.code === '23503') return res.status(409).json({ error: 'El registro está relacionado con otros datos' });
    console.error(err);
    return res.status(500).json({ error: 'Error interno del servidor' });
  });

  return app;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  if ((process.env.JWT_SECRET || '').length < 32) {
    console.error('Falta JWT_SECRET (mínimo 32 caracteres). Revise su archivo .env');
    process.exit(1);
  }
  const port = Number(process.env.PORT) || 3000;
  buildApp().listen(port, () => console.log(`DObet API escuchando en el puerto ${port}`));
  startResultsWorker();
  // Solo en el entorno de PRUEBAS: carga los datos de ejemplo una vez (si no existen). En producción no hace nada.
  if (process.env.DOBET_ENV === 'pruebas' && process.env.ADMIN_PASSWORD) {
    setTimeout(async () => {
      try {
        const { rows } = await q("select 1 from bancas where code = '901' limit 1");
        if (rows.length) return console.log('[pruebas] datos de ejemplo ya cargados');
        const { seedDemo } = await import('./demo.js');
        const out = await seedDemo({ base: `http://127.0.0.1:${port}`, user: process.env.ADMIN_USER || 'admin', pass: process.env.ADMIN_PASSWORD });
        console.log('[pruebas] datos de ejemplo cargados (bancas y terminales de prueba):', JSON.stringify(out));
      } catch (e) { console.error('[pruebas] no se pudieron cargar los datos de ejemplo:', e.message); }
    }, 3000);
  }
}
