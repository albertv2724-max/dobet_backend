// IP real del usuario cuando el tráfico pasa por Cloudflare.
// Con Cloudflare al frente, Render ve la IP de Cloudflare como cliente. Cloudflare manda la IP real en CF-Connecting-IP,
// pero ese encabezado solo se acepta si la conexión de verdad viene de un rango de Cloudflare: así nadie puede inventarse
// otra IP escribiendo el encabezado a mano (ni por la dirección directa de Render).
import net from 'node:net';

// https://www.cloudflare.com/ips-v4 y /ips-v6 (revisadas 2026-12-17)
const V4 = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'];
const V6 = ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'];

const list = new net.BlockList();
for (const c of V4) { const [a, p] = c.split('/'); list.addSubnet(a, Number(p), 'ipv4'); }
for (const c of V6) { const [a, p] = c.split('/'); list.addSubnet(a, Number(p), 'ipv6'); }

export function isCloudflareIp(ip) {
  const s = String(ip || '').replace(/^::ffff:/i, '');
  const kind = net.isIP(s);
  return kind === 0 ? false : list.check(s, kind === 4 ? 'ipv4' : 'ipv6');
}

/** IP real: la de CF-Connecting-IP si la conexión viene de Cloudflare y el valor es una IP válida; si no, la que ya había. */
export function realIp(peerIp, cfHeader) {
  const h = String(cfHeader || '').trim();
  if (isCloudflareIp(peerIp) && net.isIP(h)) return h;
  return peerIp;
}

export function realIpMiddleware(req, _res, next) {
  if (process.env.CLOUDFLARE === 'off') return next();
  const ip = realIp(req.ip, req.headers['cf-connecting-ip']);
  if (ip !== req.ip) Object.defineProperty(req, 'ip', { value: ip, configurable: true });
  next();
}
