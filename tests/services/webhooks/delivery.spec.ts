import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('../../../src/database/connection.js', () => ({ query }));
// The guard looks the name up before connecting: a real lookup waits for the network's DNS.
const lookup = vi.hoisted(() => vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]));
vi.mock('node:dns/promises', () => ({ lookup }));

import { deliverWebhook } from '../../../src/services/webhooks/webhook-service.js';
import { t } from '../../../src/i18n/index.js';
import type { WebhookSubscription } from '../../../src/types/index.js';

// ============================================================
// A DELIVERY REACHES THE CHECKED ADDRESS, AND KEEPS A BOUNDED ANSWER.
//
// The receiver is a real HTTP server and the client is the real fetch, with
// the options the service gives it. Only the public name of the subscription
// is mapped to the local port, because the address guard refuses loopback.
// ============================================================

const realFetch = globalThis.fetch;
let server: Server;
let paths: string[];
let answer: (res: ServerResponse) => void;

beforeEach(async () => {
  paths = [];
  server = createServer((req, res) => {
    paths.push(req.url ?? '');
    answer(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    realFetch(url.replace('hooks.receiver.invalid', `127.0.0.1:${port}`), init)
  );
  query.mockReset();
  query.mockResolvedValue({ rows: [{ attempt_count: 0, retry_config: { max_retries: 5, retry_interval_seconds: 60 } }], rowCount: 1 });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Delivers once and returns the row's [status, http status, message], or undefined when it was a success. */
async function failure(): Promise<{ status: unknown; http: unknown; message: string } | undefined> {
  const subscription = { id: 'w-1', url: 'http://hooks.receiver.invalid/hook', secret: 'x' } as WebhookSubscription;
  await deliverWebhook('d-1', subscription, { event: 'payroll.run.paid' });
  const update = query.mock.calls.find(([text]) => /error_message = \$3/.test(String(text)));
  if (!update) return undefined;
  const [status, http, message] = update[1] as [unknown, unknown, string];
  return { status, http, message };
}

describe('a redirect is not followed', () => {
  it.each([301, 302, 303, 307, 308])('%i is a failed delivery with its own text, and the target is never called', async (status) => {
    answer = (res) => {
      if (paths.length === 1) res.writeHead(status, { location: '/elsewhere' }).end('moved');
      else res.writeHead(200).end('ok');
    };
    expect(await failure()).toEqual({
      status: 'pending',
      http: status,
      message: t('webhooks.delivery.redirect_not_followed', { status }, 'es'),
    });
    expect(paths).toEqual(['/hook']);
    expect(lookup).toHaveBeenCalledWith('hooks.receiver.invalid', { all: true });
  });
});

describe('the stored answer is bounded', () => {
  it('a short one is kept whole', async () => {
    answer = (res) => res.writeHead(500).end('no se pudo: ñandú');
    expect((await failure())?.message).toBe('no se pudo: ñandú');
  });

  it('a body that never ends is cut at 4096 bytes and its connection is closed', async () => {
    let closed: () => void = () => undefined;
    const hungUp = new Promise<void>((resolve) => (closed = resolve));
    answer = (res) => {
      res.writeHead(500);
      const timer = setInterval(() => res.write('a'.repeat(1000)), 1);
      res.on('close', () => {
        clearInterval(timer);
        closed();
      });
    };
    expect((await failure())?.message).toBe('a'.repeat(4096));
    await hungUp;
  });

  it('a character the limit would cut in half is left out', async () => {
    answer = (res) => res.writeHead(500).end('a' + 'ñ'.repeat(4096));
    expect((await failure())?.message).toBe('a' + 'ñ'.repeat(2047));
  });

  it('a 2xx is a success', async () => {
    answer = (res) => res.writeHead(204).end();
    expect(await failure()).toBeUndefined();
  });
});
