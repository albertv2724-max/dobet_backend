import pg from 'pg';

// numeric -> number, bigint -> number, date -> 'YYYY-MM-DD' (sin conversión de zona horaria)
pg.types.setTypeParser(1700, (v) => parseFloat(v));
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
pg.types.setTypeParser(1082, (v) => v);

export const TZ = 'America/Santo_Domingo';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: Math.min(Math.max(Number(process.env.PG_POOL_MAX) || 10, 2), 80), // conexiones a la base (por defecto 10; con mucho tráfico subirlo, sin pasar el límite del plan de la base)
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
});

export const q = (text, params) => pool.query(text, params);

export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignorar */ }
    throw err;
  } finally {
    client.release();
  }
}

/** Fecha operativa actual (día calendario en República Dominicana). */
export async function businessDate(client = pool) {
  const r = await client.query(`select (now() at time zone $1)::date as d`, [TZ]);
  return r.rows[0].d;
}

export async function audit(actor, action, detail = null, client = pool, consortiumId = null) {
  await client.query(
    'insert into audit_log (actor, action, detail, consortium_id) values ($1,$2,$3,$4)',
    [actor, action, detail ? JSON.stringify(detail) : null, consortiumId],
  );
}
