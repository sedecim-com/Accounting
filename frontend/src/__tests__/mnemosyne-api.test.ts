import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  API_CONFIG_STORAGE_KEY,
  GATEWAY_CSRF_HEADER,
  buildHeaders,
  executeMnemosyneRequest,
  getGatewayLoginUrl,
  loadApiConfigFromStorage,
  logoutGatewaySession,
  pingMnemosyneProbe,
  serializeApiConfigForStorage,
  type ApiConfig,
} from '@/services/mnemosyne-api';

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

describe('mnemosyne-api authentication, storage hygiene, and gateway alignment', () => {
  it('never persists bearer tokens to localStorage', () => {
    const serialized = serializeApiConfigForStorage(baseConfig);
    expect('token' in serialized).toBe(false);
    expect(JSON.stringify(serialized)).not.toContain('ephemeral-jwt-never-stored');
  });

  it('reads preferences saved under the pre-rename key and scrubs its token', () => {
    const store = new Map<string, string>([
      ['mnemosine_api_config_v1', JSON.stringify({ mode: 'live', language: 'en-US', token: 'old-jwt' })],
    ]);
    const loaded = loadApiConfigFromStorage(
      { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
      baseConfig,
    );
    expect(loaded.mode).toBe('live');
    expect(loaded.language).toBe('en-US');
    expect([...store.values()].join()).not.toContain('old-jwt');
  });

  it.each([
    ['already clean', JSON.stringify({ mode: 'live', language: 'es-MX' })],
    ['still holding its own token', JSON.stringify({ mode: 'live', language: 'es-MX', token: 'new-jwt' })],
    ['unreadable', '{ broken'],
  ])('upgrade with both entries, the current one %s: the old one keeps no token', (_what, current) => {
    const store = new Map<string, string>([
      [API_CONFIG_STORAGE_KEY, current],
      ['mnemosine_api_config_v1', JSON.stringify({ mode: 'demo', language: 'en-US', token: 'old-jwt' })],
    ]);
    const loaded = loadApiConfigFromStorage(
      { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
      baseConfig,
    );
    const legacy: unknown = JSON.parse(store.get('mnemosine_api_config_v1')!);
    expect(legacy).toMatchObject({ mode: 'demo', language: 'en-US' });
    expect(legacy).not.toHaveProperty('token');
    if (current === '{ broken') {
      expect(loaded).toMatchObject({ mode: 'demo', language: 'en-US', token: '' });
    } else {
      expect(loaded).toMatchObject({ mode: 'live', language: 'es-MX', token: '' });
      const stored: unknown = JSON.parse(store.get(API_CONFIG_STORAGE_KEY)!);
      expect(stored).toMatchObject({ mode: 'live', language: 'es-MX' });
      expect(stored).not.toHaveProperty('token');
    }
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

  it('sends X-Mnemosyne-Request: 1 and omits Authorization header in gateway cookie mode', () => {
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

  it('enforces src/gateway/routes.ts read-only policy on mutating calls in gateway cookie mode', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await executeMnemosyneRequest(baseConfig, 'POST', '/v1/journal-entries', { foo: 'bar' });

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

    const res = await executeMnemosyneRequest(baseConfig, 'GET', '/v1/portfolio', undefined, undefined, {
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

  it('supports /healthz gateway probe in pingMnemosyneProbe', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 'ok' }), { status: 200 }),
    );
    const res = await pingMnemosyneProbe('http://localhost:3001/', '/healthz');
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledWith('http://localhost:3001/healthz');
  });
});
