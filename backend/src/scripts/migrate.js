import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { pool } from '../db.js';

const dir = dirname(fileURLToPath(import.meta.url));
const sql = readFileSync(join(dir, '..', '..', 'schema.sql'), 'utf8');

try {
  await pool.query(sql);
  console.log('Esquema aplicado correctamente.');
} catch (e) {
  console.error('Error aplicando el esquema:', e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
