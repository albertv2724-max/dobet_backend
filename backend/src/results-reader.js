// Pizarra automática: la API de EnLoteria (src/enloteria.js) trae los resultados y quedan como sugerencia.
// Nada se aprueba solo: el administrador aprueba en su pizarra. Si no llega, la oficina lo digita a mano.
import { q } from './db.js';
import { startEnloteriaWorker } from './enloteria.js';

// aiModel lo usa solo el asistente de WhatsApp (no la pizarra).
export const DEFAULT_SETTINGS = { apiEnabled: true, aiModel: 'claude-haiku-5-5' };
// Páginas donde el asistente de WhatsApp puede consultar resultados oficiales.
export const AI_DOMAINS = ['enloteria.com', 'loteka.com.do', 'leidsa.com', 'laprimera.do', 'loteriasdominicanas.com', 'conectate.com.do'];

export async function getSettings() {
  const r = (await q("select value from app_settings where key = 'auto_results'")).rows[0];
  return { ...DEFAULT_SETTINGS, ...(r?.value || {}) };
}

/** Arranca la consulta automática a la API de EnLoteria (cada 30 s). */
export function startResultsWorker() {
  startEnloteriaWorker();
}
