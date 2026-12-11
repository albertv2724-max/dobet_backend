// Conexión con el proveedor de recargas.
// Hoy no hay proveedor contratado: el modo "manual" deja la recarga como "pendiente"
// y la oficina la aplica a mano y la marca como "aplicada" en el panel.
// Cuando se contrate un proveedor, se agrega aquí su función send() y se elige en el consorcio.
const PROVIDERS = {
  manual: {
    name: 'Manual (oficina)',
    async send() { return { status: 'pending', ref: null }; },
  },
};

export const providerNames = () => Object.entries(PROVIDERS).map(([id, p]) => ({ id, name: p.name }));

export async function sendRecharge(providerId, recharge) {
  const p = PROVIDERS[providerId] || PROVIDERS.manual;
  try {
    return await p.send(recharge);
  } catch (e) {
    return { status: 'failed', ref: null, note: String(e.message || e).slice(0, 200) };
  }
}
