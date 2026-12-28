import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn());
vi.mock('../../../src/database/connection.js', () => ({ query }));

// The SSRF guard resolves hostnames before connecting: mock DNS so tests stay
// deterministic and never touch the network.
const lookup = vi.hoisted(() => vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]));
vi.mock('node:dns/promises', () => ({ lookup }));

import { TEST_WEBHOOK_EVENT, testWebhook } from '../../../src/services/webhooks/webhook-service.js';
import webhooksRouter from '../../../src/api/rest/routes/webhooks.js';
import { errorHandler } from '../../../src/api/rest/middleware/error-handler.js';
import { negotiateLocale } from '../../../src/api/rest/middleware/locale.js';
import { hashWebhookSignature } from '../../../src/utils/encryption.js';
import { t } from '../../../src/i18n/index.js';
import type { WebhookSubscription } from '../../../src/types/index.js';

// ============================================================
// MNE-001-1248 (#1316): POST /v1/webhooks/:id/test
//
// Delivers a real signed `test.ping` to the named subscription of the caller's
// tenant (without writing webhook_deliveries) and reports the receiver's HTTP
// status or why delivery failed; unknown, malformed, and cross-tenant ids
// return null / 404.
// ============================================================

const realFetch = globalThis.fetch;
const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const WEBHOOK_A_ID = randomUUID();
const WEBHOOK_B_ID = randomUUID();
const SIGNING_SECRET = 'whsec_test_signing_secret_never_leak_1234567890';

const SUBSCRIPTION_A: WebhookSubscription = {
  id: WEBHOOK_A_ID,
  tenant_id: TENANT_A,
  url: 'http://hooks.receiver.invalid/test-endpoint',
  events: ['payroll.run.paid'],
  secret: SIGNING_SECRET,
  is_active: true,
  retry_config: { max_retries: 5, retry_interval_seconds: 60 },
  created_at: new Date('2026-12-01T00:00:00Z'),
  updated_at: new Date('2026-12-01T00:00:00Z'),
};

interface CapturedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage['headers'];
  body: string;
}

let receiver: Server;
let receiverPort: number;
let captured: CapturedRequest[];
let respond: (req: IncomingMessage, res: ServerResponse) => void;

function mockSubscriptionLookup(sub: WebhookSubscription | null): void {
  query.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.includes('FROM webhook_subscriptions') && params?.[0] === sub?.id && params?.[1] === sub?.tenant_id) {
      return { rows: sub ? [sub] : [], rowCount: sub ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  });
}

beforeEach(async () => {
  captured = [];
  respond = (_req, res) => res.writeHead(200).end('ok');
  receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      captured.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      respond(req, res);
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
  receiverPort = (receiver.address() as AddressInfo).port;

  vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) => {
    const target = typeof url === 'string' ? url : url.toString();
    return realFetch(target.replace('hooks.receiver.invalid', `127.0.0.1:${receiverPort}`), init);
  });

  lookup.mockReset();
  lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  query.mockReset();
  mockSubscriptionLookup(SUBSCRIPTION_A);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  receiver.closeAllConnections();
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
});

describe('testWebhook service (MNE-001-1248)', () => {
  it('delivers a signed test.ping to the owned subscription and reports the 2xx status', async () => {
    respond = (_req, res) => res.writeHead(204).end();

    const result = await testWebhook(WEBHOOK_A_ID, TENANT_A);

    expect(result).not.toBeNull();
    expect(result).toMatchObject({
      sent: true,
      http_status_code: 204,
      error: null,
    });
    expect(result?.delivery_id).toMatch(/^[0-9a-f-]{36}$/i);

    // Scoped by id AND tenant_id in SQL; nothing written to webhook_deliveries.
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/WHERE id = \$1 AND tenant_id = \$2/);
    expect(sql).not.toMatch(/SELECT \*/);
    expect(params).toEqual([WEBHOOK_A_ID, TENANT_A]);

    // Real signed POST reached the subscriber.
    expect(captured).toHaveLength(1);
    const req = captured[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('/test-endpoint');
    expect(req.headers['x-webhook-id']).toBe(result!.delivery_id);
    expect(req.headers['x-webhook-event']).toBe(TEST_WEBHOOK_EVENT);

    const timestamp = req.headers['x-webhook-timestamp'] as string;
    expect(timestamp).toMatch(/^\d+$/);
    const expectedSig = `t=${timestamp},v1=${hashWebhookSignature(`${timestamp}.${req.body}`, SIGNING_SECRET)}`;
    expect(req.headers['x-webhook-signature']).toBe(expectedSig);

    const parsed = JSON.parse(req.body) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      id: `whd_${result!.delivery_id.substring(0, 8)}`,
      event: 'test.ping',
      tenant_id: TENANT_A,
      data: { message: 'Test webhook delivery' },
    });
    expect(JSON.stringify(result)).not.toContain(SIGNING_SECRET);
  });

  it('reports non-2xx failure with HTTP status and bounded response excerpt', async () => {
    respond = (_req, res) => res.writeHead(502).end('bad gateway from receiver');

    const result = await testWebhook(WEBHOOK_A_ID, TENANT_A);

    expect(result).toMatchObject({
      sent: false,
      http_status_code: 502,
      error: 'bad gateway from receiver',
    });
    expect(result?.delivery_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(JSON.stringify(result)).not.toContain(SIGNING_SECRET);
  });

  it('reports a clear HTTP status fallback when a non-2xx receiver sends an empty body', async () => {
    respond = (_req, res) => res.writeHead(403).end();

    const result = await testWebhook(WEBHOOK_A_ID, TENANT_A);

    expect(result).toMatchObject({
      sent: false,
      http_status_code: 403,
      error: 'HTTP 403',
    });
  });

  it('bounds an oversized error body to 4096 bytes', async () => {
    respond = (_req, res) => res.writeHead(500).end('x'.repeat(10_000));

    const result = await testWebhook(WEBHOOK_A_ID, TENANT_A);

    expect(result?.sent).toBe(false);
    expect(result?.http_status_code).toBe(500);
    expect(result?.error).toBe('x'.repeat(4096));
  });

  it('does not follow 3xx redirects and returns the redirect catalog key', async () => {
    respond = (req, res) => {
      if (req.url === '/test-endpoint') {
        res.writeHead(302, { location: '/redirected' }).end('moved');
      } else {
        res.writeHead(200).end('should never be reached');
      }
    };

    const result = await testWebhook(WEBHOOK_A_ID, TENANT_A);

    expect(captured.map((r) => r.url)).toEqual(['/test-endpoint']);
    expect(result).toMatchObject({
      sent: false,
      http_status_code: 302,
      error: { key: 'webhooks.delivery.redirect_not_followed', params: { status: 302 } },
    });
  });

  it.each(['127.0.0.1', '169.254.169.254', '10.0.0.5'])(
    'blocks SSRF when DNS resolves to non-public address %s without calling fetch',
    async (privateIp) => {
      lookup.mockResolvedValueOnce([{ address: privateIp, family: 4 }]);
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      const result = await testWebhook(WEBHOOK_A_ID, TENANT_A);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        sent: false,
        http_status_code: null,
        error: {
          key: 'webhooks.url.resolves_not_public',
          params: { host: 'hooks.receiver.invalid', address: privateIp },
        },
      });
    }
  );

  it('aborts a hanging receiver after timeoutMs and reports the timeout', async () => {
    respond = () => {
      // Intentionally never respond so AbortSignal.timeout fires.
    };

    const result = await testWebhook(WEBHOOK_A_ID, TENANT_A, { timeoutMs: 60 });

    expect(result?.sent).toBe(false);
    expect(result?.http_status_code).toBeNull();
    expect(typeof result?.error).toBe('string');
    if (typeof result?.error === 'string') {
      expect(result.error).toMatch(/timeout|abort/i);
    }
    expect(JSON.stringify(result)).not.toContain(SIGNING_SECRET);
  });

  it('reports network failure with error code when fetch rejects', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const netErr = Object.assign(new TypeError('fetch failed'), { cause });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(netErr));

    const result = await testWebhook(WEBHOOK_A_ID, TENANT_A);

    expect(result).toMatchObject({
      sent: false,
      http_status_code: null,
      error: 'fetch failed (ECONNREFUSED)',
    });
  });

  it('returns null for another tenant subscription, unknown UUID, or malformed id', async () => {
    expect(await testWebhook(WEBHOOK_A_ID, TENANT_B)).toBeNull();
    expect(await testWebhook(WEBHOOK_B_ID, TENANT_A)).toBeNull();
    expect(await testWebhook('not-a-uuid', TENANT_A)).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
    expect(captured).toHaveLength(0);
  });
});

describe('POST /v1/webhooks/:id/test route (MNE-001-1248)', () => {
  let apiServer: Server;
  let apiBase: string;
  let activeTenantId: string;

  beforeAll(async () => {
    activeTenantId = TENANT_A;
    const app = express();
    app.use(express.json());
    app.use(negotiateLocale);
    app.use((req, _res, next) => {
      req.headers['x-request-id'] = 'req-test-1';
      req.user = {
        user_id: 'u-1',
        tenant_id: activeTenantId,
        entities: ['e-1'],
        permissions: ['settings:manage'],
      } as never;
      req.tenantId = activeTenantId;
      next();
    });
    app.use('/v1/webhooks', webhooksRouter);
    app.use(errorHandler);

    await new Promise<void>((resolve) => {
      apiServer = app.listen(0, '127.0.0.1', () => resolve());
    });
    apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
  });

  async function postTest(
    id: string,
    acceptLanguage?: string
  ): Promise<{ response: globalThis.Response; body: Record<string, unknown> }> {
    const response = await realFetch(`${apiBase}/v1/webhooks/${id}/test`, {
      method: 'POST',
      headers: acceptLanguage ? { 'accept-language': acceptLanguage } : {},
    });
    const body = (await response.json()) as Record<string, unknown>;
    return { response, body };
  }

  it('returns 200 with sent: true and receiver HTTP status on 2xx', async () => {
    activeTenantId = TENANT_A;
    respond = (_req, res) => res.writeHead(201).end('accepted');

    const { response, body } = await postTest(WEBHOOK_A_ID);

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      sent: true,
      http_status_code: 201,
      error: null,
    });
    expect((body.data as { delivery_id: string }).delivery_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(body.meta).toMatchObject({ request_id: 'req-test-1', version: 'v1' });
  });

  it('returns 200 with sent: false, status code, and reason when the receiver fails', async () => {
    activeTenantId = TENANT_A;
    respond = (_req, res) => res.writeHead(500).end('boom');

    const { response, body } = await postTest(WEBHOOK_A_ID);

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      sent: false,
      http_status_code: 500,
      error: 'boom',
    });
  });

  it('renders keyed delivery failures in the requested Accept-Language', async () => {
    activeTenantId = TENANT_A;
    lookup.mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);

    const en = await postTest(WEBHOOK_A_ID, 'en-US');
    expect(en.response.status).toBe(200);
    expect(en.response.headers.get('content-language')).toBe('en-US');
    expect(en.response.headers.get('vary')).toContain('Accept-Language');
    expect(en.body.data).toMatchObject({
      sent: false,
      http_status_code: null,
      error: t('webhooks.url.resolves_not_public', { host: 'hooks.receiver.invalid', address: '169.254.169.254' }, 'en'),
    });
    expect(en.body.meta).toMatchObject({ language: 'en' });

    const es = await postTest(WEBHOOK_A_ID, 'es-MX');
    expect(es.response.status).toBe(200);
    expect(es.response.headers.get('content-language')).toBe('es-MX');
    expect(es.body.data).toMatchObject({
      sent: false,
      http_status_code: null,
      error: t('webhooks.url.resolves_not_public', { host: 'hooks.receiver.invalid', address: '169.254.169.254' }, 'es'),
    });
    expect(es.body.meta).toMatchObject({ language: 'es' });
  });

  it('returns 404 RESOURCE_NOT_FOUND for cross-tenant, unknown, and malformed ids', async () => {
    activeTenantId = TENANT_B;
    const crossTenant = await postTest(WEBHOOK_A_ID);
    expect(crossTenant.response.status).toBe(404);
    expect((crossTenant.body.errors as Array<{ code: string }>)[0].code).toBe('RESOURCE_NOT_FOUND');

    activeTenantId = TENANT_A;
    const unknown = await postTest(WEBHOOK_B_ID);
    expect(unknown.response.status).toBe(404);
    expect((unknown.body.errors as Array<{ code: string }>)[0].code).toBe('RESOURCE_NOT_FOUND');

    const malformed = await postTest('not-a-uuid');
    expect(malformed.response.status).toBe(404);
    expect((malformed.body.errors as Array<{ code: string }>)[0].code).toBe('RESOURCE_NOT_FOUND');
  });
});
