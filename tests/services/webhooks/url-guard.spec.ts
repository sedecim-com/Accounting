import { beforeEach, describe, it, expect, vi } from 'vitest';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({ lookup }));

import { assertDestinoPublico, assertUrlDeWebhook } from '../../../src/services/webhooks/url-guard.js';
import { ValidationError } from '../../../src/utils/errors.js';

/**
 * EL GUARDIÁN DE LA URL SALIENTE (R2).
 *
 * Un webhook es el servidor haciendo POST a una URL escrita por un usuario:
 * sin guardián, 169.254.169.254 devuelve credenciales del metadata endpoint
 * y localhost alcanza los servicios internos del propio host.
 */
describe('assertUrlDeWebhook', () => {
  it('acepta destinos públicos http(s)', () => {
    expect(() => assertUrlDeWebhook('https://hooks.example.com/x')).not.toThrow();
    expect(() => assertUrlDeWebhook('http://api.cliente.mx/webhook')).not.toThrow();
  });

  it.each([
    ['metadata AWS/GCP', 'http://169.254.169.254/latest/meta-data/'],
    ['loopback', 'http://127.0.0.1:8080/'],
    ['loopback con puerto del propio servicio', 'http://127.1.2.3/v1/admin'],
    ['red privada 10/8', 'https://10.0.0.5/hook'],
    ['red privada 172.16/12', 'https://172.20.1.1/hook'],
    ['red privada 192.168/16', 'https://192.168.1.10/hook'],
    ['CGNAT', 'https://100.64.0.1/hook'],
    ['cero', 'http://0.0.0.0/'],
    ['IPv6 loopback', 'http://[::1]/hook'],
    ['IPv6 ULA', 'http://[fd12:3456::1]/hook'],
    ['IPv4 mapeada en IPv6', 'http://[::ffff:10.0.0.1]/hook'],
    ['localhost por nombre', 'http://localhost:9999/'],
    ['nombre interno', 'https://db.internal/hook'],
  ])('rechaza %s', (_caso, url) => {
    expect(() => assertUrlDeWebhook(url)).toThrow(ValidationError);
  });

  it.each([
    ['esquema ftp', 'ftp://files.example.com/x'],
    ['esquema file', 'file:///etc/passwd'],
    ['credenciales en la URL', 'https://user:pass@example.com/hook'],
    ['no-URL', 'not a url'],
  ])('rechaza %s', (_caso, url) => {
    expect(() => assertUrlDeWebhook(url)).toThrow(ValidationError);
  });
});

// One address of each special-purpose block, at an edge where the block has one.
const NOT_PUBLIC = [
  '0.1.2.3', '10.255.255.255', '100.64.0.0', '100.127.255.255', '127.0.0.1', '169.254.169.254',
  '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.0.1',
  '198.18.0.1', '198.19.255.255', '198.51.100.1', '203.0.113.1', '224.0.0.1', '239.255.255.255',
  '240.0.0.1', '255.255.255.255',
  '::', '::1', '::a00:1', '::808:808', '::ffff:10.0.0.1', '::ffff:a00:1', '::ffff:c612:1',
  '64:ff9b::a00:1', '64:ff9b::a9fe:a9fe', '64:ff9b:1::1', '100::1', '100:0:0:1::1', '2001::1',
  '2001:db8::1', '2002:a00:1::1', '3fff::1', '5f00::1', 'fc00::1', 'fdff::1', 'fe80::1',
  'fe90::1', 'febf::1', 'fec0::1', 'ff02::1',
];

// The neighbours on the other side of those edges, and real public addresses.
const PUBLIC = [
  '1.1.1.1', '9.255.255.255', '11.0.0.1', '100.63.255.255', '100.128.0.1', '169.253.255.255',
  '172.15.255.255', '172.32.0.1', '192.0.1.1', '198.17.255.255', '198.20.0.1', '223.255.255.255',
  '::ffff:8.8.8.8', '64:ff9b::808:808', '2001:200::1', '2001:4860:4860::8888', '2606:4700:4700::1111',
];

const asUrl = (address: string): string => `https://${address.includes(':') ? `[${address}]` : address}/hook`;

describe('a webhook reaches public addresses only', () => {
  beforeEach(() => {
    lookup.mockReset();
  });

  it.each(NOT_PUBLIC)('%s is refused when it is written and when a name resolves to it', async (address) => {
    expect(() => assertUrlDeWebhook(asUrl(address))).toThrow(ValidationError);
    lookup.mockResolvedValue([{ address: '1.1.1.1' }, { address }]);
    const refused = await assertDestinoPublico('https://hooks.example.com/x').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as ValidationError).messageKey).toEqual({
      key: 'webhooks.url.resolves_not_public',
      params: { host: 'hooks.example.com', address },
    });
  });

  it.each(PUBLIC)('%s is accepted when it is written and when a name resolves to it', async (address) => {
    expect(() => assertUrlDeWebhook(asUrl(address))).not.toThrow();
    lookup.mockResolvedValue([{ address }]);
    await expect(assertDestinoPublico('https://hooks.example.com/x')).resolves.toBeUndefined();
  });
});
