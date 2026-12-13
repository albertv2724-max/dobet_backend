// Panel DObet instalable en el teléfono. No guarda nada en caché: siempre pide al servidor,
// así cada cambio del panel llega al teléfono al momento y los datos nunca son viejos.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => { /* sin caché: el navegador va directo al servidor */ });
