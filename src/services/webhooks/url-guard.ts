import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { ValidationError } from '../../utils/errors.js';

// ============================================================
// EL GUARDIÁN DE LA URL SALIENTE (R2).
//
// Un webhook saliente es el servidor haciendo POST a una URL que escribió un
// usuario: sin guardián, esa URL puede ser 169.254.169.254 (credenciales del
// metadata endpoint), localhost (los servicios internos del propio host) o
// la red privada — SSRF de libro. La validación corre DOS veces:
//
//   · al CREAR la suscripción (sintáctica): rechaza esquemas raros, IPs
//     literales privadas y nombres obviamente internos — el error le llega
//     al humano que puede corregirlo;
//   · al ENTREGAR (resuelta): el DNS se resuelve y cada dirección se
//     verifica contra los rangos no públicos — cierra el nombre público que
//     apunta adentro.
//
// NOTE: the window that remains. The check covers the answer DNS gave at that
// moment, and `fetch` resolves the name again when it connects. Making both
// one lookup takes a dispatcher of undici, whose classes Node does not export
// and which is not a dependency of this program.
// ============================================================

const ESQUEMAS = new Set(['http:', 'https:']);

// Every block of the IANA special-purpose registries (IPv4 and IPv6) that is
// not a destination on the public internet, plus multicast and the ranges
// kept for the future.
const IPV4_NOT_PUBLIC: ReadonlyArray<readonly [net: string, prefix: number]> = [
  ['0.0.0.0', 8],       // this network
  ['10.0.0.0', 8],      // private
  ['100.64.0.0', 10],   // shared address space (CGNAT)
  ['127.0.0.0', 8],     // loopback
  ['169.254.0.0', 16],  // link-local, cloud metadata included
  ['172.16.0.0', 12],   // private
  ['192.0.0.0', 24],    // IETF protocol assignments
  ['192.0.2.0', 24],    // documentation
  ['192.88.99.0', 24],  // 6to4 relay, retired
  ['192.168.0.0', 16],  // private
  ['198.18.0.0', 15],   // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24],  // documentation
  ['224.0.0.0', 4],     // multicast
  ['240.0.0.0', 4],     // reserved, broadcast included
];

const IPV6_NOT_PUBLIC: ReadonlyArray<readonly [net: string, prefix: number]> = [
  ['::', 96],           // unspecified, loopback and IPv4-compatible
  ['64:ff9b:1::', 48],  // local-use NAT64
  ['100::', 64],        // discard-only
  ['100:0:0:1::', 64],  // dummy prefix
  ['2001::', 23],       // IETF protocol assignments, Teredo included
  ['2001:db8::', 32],   // documentation
  ['2002::', 16],       // 6to4, retired: it embeds an IPv4 address
  ['3fff::', 20],       // documentation
  ['5f00::', 16],       // segment routing
  ['fc00::', 7],        // unique local
  ['fe80::', 10],       // link-local
  ['fec0::', 10],       // site-local, retired
  ['ff00::', 8],        // multicast
];

/** BlockList reads an IPv4-mapped address (::ffff:a.b.c.d) against the IPv4 blocks by itself. */
const NOT_PUBLIC = new BlockList();
for (const [net, prefix] of IPV4_NOT_PUBLIC) {
  NOT_PUBLIC.addSubnet(net, prefix, 'ipv4');
  // The same block as NAT64 embeds it, in the last 32 bits of 64:ff9b::/96.
  // The rest of that prefix reaches public addresses and stays open.
  NOT_PUBLIC.addSubnet(`64:ff9b::${net}`, 96 + prefix, 'ipv6');
}
for (const [net, prefix] of IPV6_NOT_PUBLIC) NOT_PUBLIC.addSubnet(net, prefix, 'ipv6');

/** False for what is not an IP address: a name is judged once it is resolved. */
function isNotPublic(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && NOT_PUBLIC.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

const NOMBRES_INTERNOS = /(^|\.)(localhost|local|internal|localdomain)$/i;

/** Validación sintáctica, para el momento de crear la suscripción. */
export function assertUrlDeWebhook(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ValidationError(`"${url}" is not a valid URL.`);
  }
  if (!ESQUEMAS.has(u.protocol)) {
    throw new ValidationError(`Webhook URLs must be http(s); got "${u.protocol}"`);
  }
  if (u.username || u.password) {
    throw new ValidationError('Webhook URLs must not carry credentials.');
  }
  const host = u.hostname;
  if (isNotPublic(host.replace(/^\[|\]$/g, ''))) {
    throw new ValidationError({ key: 'webhooks.url.address_not_public', params: { host } });
  }
  if (NOMBRES_INTERNOS.test(host)) {
    throw new ValidationError(`"${host}" is an internal name: a webhook must point at a public endpoint.`);
  }
  return u;
}

/**
 * Validación resuelta, para el momento de entregar: el nombre se resuelve y
 * TODAS sus direcciones deben ser públicas. Lanza ValidationError si alguna
 * apunta adentro; deja pasar errores de red (el reintento normal los trata).
 */
export async function assertDestinoPublico(url: string): Promise<void> {
  const u = assertUrlDeWebhook(url);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return; // ya validada arriba
  let direcciones: Array<{ address: string }>;
  try {
    direcciones = await lookup(host, { all: true });
  } catch {
    // No resolver no es «apunta adentro»: se deja al fetch fallar y reintentar.
    return;
  }
  const inside = direcciones.find((d) => isNotPublic(d.address));
  if (inside) {
    throw new ValidationError({ key: 'webhooks.url.resolves_not_public', params: { host, address: inside.address } });
  }
}
