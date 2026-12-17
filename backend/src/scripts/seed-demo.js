// Llena un entorno de PRUEBAS con datos de ejemplo (grupo, ruta, bancas y terminales) usando la API.
// Uso:  BASE_URL=https://<api-de-pruebas> ADMIN_USER=admin ADMIN_PASSWORD=... npm run seed:demo
// Se niega a correr contra un servidor que no sea de pruebas (DOBET_ENV=pruebas).
const base = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const call = async (m, p, { token, body } = {}) => {
  const r = await fetch(base + p, {
    method: m,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${m} ${p} -> ${r.status} ${j.error || ''}`);
  return j;
};

const health = await call('GET', '/api/health');
if (health.env !== 'pruebas') {
  console.error(`Este servidor dice ser "${health.env}". Solo se llena un entorno con DOBET_ENV=pruebas. No se hizo nada.`);
  process.exit(1);
}
const { token } = await call('POST', '/api/admin/login', {
  body: { username: process.env.ADMIN_USER || 'admin', password: process.env.ADMIN_PASSWORD || '' },
});
const { group } = await call('POST', '/api/admin/groups', { token, body: { name: `Grupo Demo ${Date.now() % 10000}`, void_minutes: 25 } });
const { route } = await call('POST', '/api/admin/routes', { token, body: { name: 'RUTA DEMO', groupId: group.id } });
const out = [];
for (let i = 1; i <= 5; i++) {
  const code = String(900 + i);
  let b;
  try {
    b = await call('POST', '/api/admin/bancas', { token, body: { code, name: `Banca Demo ${i}`, groupId: group.id, routeId: route.id, dailyLimit: 5000 } });
  } catch (e) {
    if (String(e.message).includes('409')) { out.push({ banca: code, cajero: '(ya existía)' }); continue; } // se puede correr otra vez sin duplicar
    throw e;
  }
  out.push({ banca: code, cajero: b.terminal.cashier, clave: b.terminal.initialPassword, codigo_de_validacion: b.terminal.pairCode });
}
console.log('Datos de ejemplo creados en', base);
console.table(out);
