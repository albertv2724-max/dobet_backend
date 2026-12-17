// Llena un entorno de PRUEBAS con datos de ejemplo.
// Uso:  BASE_URL=https://<api-de-pruebas> ADMIN_USER=admin ADMIN_PASSWORD=... npm run seed:demo
import { seedDemo } from '../demo.js';
try {
  const out = await seedDemo({ base: process.env.BASE_URL || 'http://localhost:3000', user: process.env.ADMIN_USER || 'admin', pass: process.env.ADMIN_PASSWORD || '' });
  console.table(out);
} catch (e) { console.error(e.message); process.exit(1); }
