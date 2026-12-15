import 'dotenv/config';
import { pool } from '../db.js';
import { hash } from '../util.js';

const LOTTERIES = [
  ['angui-9', 'ANGUI 9A.M.', '08:50'],
  ['angui-10', 'ANGUI 10 A.M.', '09:50'],
  ['angui-11', 'ANGUI 11A.M.', '10:50'],
  ['angui-12', 'ANGUI 12P.M.', '11:50'],
  ['real', 'Real T.', '12:55'],
  ['nac-tarde', 'Nac. Tarde', '14:30'],
  ['loteka', 'Loteka', '19:55'],
  ['nacional', 'Nacional', '20:50'],
  ['leidsa', 'Leidsa', '20:55'],
];

try {
  const user = (process.env.ADMIN_USER || 'admin').toLowerCase();
  const pass = process.env.ADMIN_PASSWORD || '';
  if (pass.length < 10) {
    throw new Error('Defina ADMIN_PASSWORD en .env con al menos 10 caracteres');
  }
  const force = process.env.FORCE_ADMIN_RESET === '1';
  await pool.query(
    `insert into admin_users (username, password_hash, consortium_id, is_super) values ($1,$2,1,true)
     on conflict (username) do ${force
    ? 'update set password_hash = excluded.password_hash, failed_attempts = 0, locked_until = null, tokens_valid_after = now()'
    : 'nothing'}`,
    [user, await hash(pass)],
  );
  // El administrador del .env es el dueño de la plataforma (superadministrador)
  await pool.query('update admin_users set is_super = true where lower(username) = $1', [user]);

  let sort = 0;
  for (const [id, name, close] of LOTTERIES) {
    await pool.query(
      `insert into lotteries (id, name, close_time, sort) values ($1,$2,$3,$4)
       on conflict (id) do nothing`,
      [id, name, close, sort++],
    );
  }
  console.log(`Listo. Administrador "${user}" listo y ${LOTTERIES.length} loterías cargadas.`);
  console.log('Revise las horas de cierre desde el panel admin (PUT /api/admin/lotteries/:id).');
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
