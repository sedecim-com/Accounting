import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  API_CONFIG_STORAGE_KEY,
  GATEWAY_CSRF_HEADER,
  buildHeaders,
  executeMnemosineRequest,
  getGatewayLoginUrl,
  loadApiConfigFromStorage,
  logoutGatewaySession,
  pingMnemosineProbe,
  serializeApiConfigForStorage,
  type ApiConfig,
} from '@/services/mnemosine-api';

afterEach(() => {
  vi.restoreAllMocks();
});

const baseConfig: ApiConfig = {
  mode: 'live',
  baseUrl: '',
  token: 'ephemeral-jwt-never-stored',
  entityId: '11111111-1111-4111-8111-111111111111',
  language: 'es-MX',
  useGatewayCookie: true,
};

describe('mnemosine-api authentication, storage hygiene, and gateway alignment', () => {
  it('never persists bearer tokens to localStorage', () => {
    const serialized = serializeApiConfigForStorage(baseConfig);
    expect('token' in serialized).toBe(false);
    expect(JSON.stringify(serialized)).not.toContain('ephemeral-jwt-never-stored');
  });

  it('scrubs legacy persisted tokens on load and resets token to empty string', () => {
    const store = new Map<string, string>();
    store.set(
      API_CONFIG_STORAGE_KEY,
      JSON.stringify({
        mode: 'live',
        baseUrl: 'http://localhost:3001',
        token: 'leaked-legacy-jwt',
        entityId: '11111111-1111-4111-8111-111111111111',
        language: 'en-US',
        useGatewayCookie: true,
      }),
    );
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };

    const loaded = loadApiConfigFromStorage(mockStorage, baseConfig);
    expect(loaded.token).toBe('');
    expect(loaded.useGatewayCookie).toBe(true);
    expect(loaded.language).toBe('en-US');
    // Rewritten storage must no longer contain the legacy token
    expect(store.get(API_CONFIG_STORAGE_KEY)).not.toContain('leaked-legacy-jwt');
  });

  it('sends X-Mnemosine-Request: 1 and omits Authorization header in gateway cookie mode', () => {
    const headers = buildHeaders(baseConfig);
    expect(headers[GATEWAY_CSRF_HEADER]).toBe('1');
    expect(headers.Authorization).toBeUndefined();
    expect(headers['X-Entity-Id']).toBe(baseConfig.entityId);
  });

  it('sends Authorization Bearer only when gateway cookie mode is disabled', () => {
    const headers = buildHeaders({ ...baseConfig, useGatewayCookie: false });
    expect(headers.Authorization).toBe('Bearer ephemeral-jwt-never-stored');
    expect(headers[GATEWAY_CSRF_HEADER]).toBeUndefined();
  });

  // MNE-001-1440: docs/SCOPE.md, nothing is posted, sealed or closed from the browser.
  it.each(
    [true, false].flatMap((useGatewayCookie) =>
      ['POST', 'PUT', 'PATCH', 'DELETE'].map((method) => ({ method, useGatewayCookie })),
    ),
  )('sends no $method on real data (gateway cookie: $useGatewayCookie)', async ({ method, useGatewayCookie }) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await executeMnemosineRequest({ ...baseConfig, useGatewayCookie }, method, '/v1/journal-entries', { foo: 'bar' });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(405);
    expect(result.error).toContain('GET/HEAD');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('executes GET /v1 requests through gateway with same-origin credentials and CSRF header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const res = await executeMnemosineRequest(baseConfig, 'GET', '/v1/portfolio', undefined, undefined, {
      includeEntityHeader: false,
    });
    expect(res.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('/v1/portfolio');
    expect(init?.credentials).toBe('same-origin');
    expect((init?.headers as Record<string, string>)[GATEWAY_CSRF_HEADER]).toBe('1');
    expect((init?.headers as Record<string, string>).Authorization).toBeUndefined();
    expect((init?.headers as Record<string, string>)['X-Entity-Id']).toBeUndefined();
  });

  it('builds /auth/login URL and sends CSRF header on POST /auth/logout', async () => {
    expect(getGatewayLoginUrl('https://mnemosine.web.app/')).toBe('https://mnemosine.web.app/auth/login');
    expect(getGatewayLoginUrl('')).toBe('/auth/login');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const res = await logoutGatewaySession('');
    expect(res.ok).toBe(true);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('/auth/logout');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)[GATEWAY_CSRF_HEADER]).toBe('1');
  });

  it('supports /healthz gateway probe in pingMnemosineProbe', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 }),
    );
    const res = await pingMnemosineProbe('http://localhost:3001/', '/healthz');
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledWith('http://localhost:3001/healthz');
  });

  // MNE-001-1440: `fetch` gives the status before the body, which may break off after it.
  const cut = (status: number) =>
    new Response(
      new ReadableStream({
        start: (body) => body.enqueue(new TextEncoder().encode('{"error":{"message":"PARTIAL')),
        pull: (body) => body.error(new TypeError('terminated')),
      }),
      { status, headers: { 'x-request-id': 'r-1' } },
    );

  it.each([200, 401, 403, 500])('an answer of %i whose body breaks off keeps its status and headers, is no success and gives no part of the body', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(cut(status));
    const res = await executeMnemosineRequest(baseConfig, 'GET', '/v1/invoices');
    expect(res).toMatchObject({ ok: false, status, data: null, headers: { 'x-request-id': 'r-1' } });
    expect(res.error).toContain(`HTTP ${status}`);
    expect(JSON.stringify(res)).not.toContain('PARTIAL');
  });

  it('a request that got no headers has no status', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await executeMnemosineRequest(baseConfig, 'GET', '/v1/invoices')).toMatchObject({ ok: false, status: 0, error: 'Failed to fetch' });
  });

  it.each([[200, true], [500, false]])('closing the session, %i and a body that breaks off: the status says whether it was closed', async (status, ok) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(cut(status));
    expect(await logoutGatewaySession('')).toMatchObject({ ok, status, data: null });
  });

  it.each([200, 503])('a probe of %i whose body breaks off is not healthy, and keeps its status', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(cut(status));
    const res = await pingMnemosineProbe('', '/healthz');
    expect(res).toMatchObject({ ok: false, status });
    expect(res.detail).not.toContain('PARTIAL');
  });
});
