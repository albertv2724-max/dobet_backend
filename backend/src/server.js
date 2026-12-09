import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { q } from './db.js';
import { HttpError } from './util.js';
import posRoutes from './routes/pos.js';
import collectorRoutes from './routes/collector.js';
import adminRoutes from './routes/admin.js';

export function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);

  app.use(helmet());

  // La app Android (Capacitor) llega desde https://localhost; el panel web desde CORS_ORIGINS.
  const allowed = new Set([
    'https://localhost', 'capacitor://localhost', 'http://localhost',
    ...(process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  ]);
  app.use(cors({
    origin: (origin, cb) => cb(null, !origin || allowed.has(origin)),
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 600,
  }));
  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', async (_req, res) => {
    try {
      await q('select 1');
      res.json({ ok: true, time: new Date().toISOString() });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  app.use('/api/pos', posRoutes);
  app.use('/api/collector', collectorRoutes);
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
}
