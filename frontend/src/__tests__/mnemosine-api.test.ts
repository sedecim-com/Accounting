import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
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

// MNE-001-1440: the tabs of a browser send the same cookie and share its storage, each with its own memory. Here a tab
// is a copy of the module, and no notice goes from one to another: what each one knows, it reads.
describe('while a tab closes the session, no tab asks with it', () => {
  type Tab = typeof import('@/services/mnemosine-api');
  const LIFE = 150_000;
  const READ = { data: ['ROW'] };
  /** The closings on their way: how to answer each one, and how its page dies. */
  interface Closing { host: string; answer: (status?: number | 'network') => Promise<void>; die: () => void }
  let answers: Array<(r: Response | Error) => void>;
  let reads: string[];
  let holdRead: Promise<void> | undefined;

  const newTab = async (): Promise<Tab> => {
    vi.resetModules();
    return import('@/services/mnemosine-api');
  };
  const close = (tab: Tab, baseUrl = 'http://localhost:3000'): Closing => {
    const timers = vi.spyOn(globalThis, 'setInterval');
    const closed = tab.logoutGatewaySession(baseUrl);
    const mine = timers.mock.results.map((r) => r.value as ReturnType<typeof setInterval>);
    timers.mockRestore();
    const respond = answers.pop()!;
    return {
      host: new URL(baseUrl, window.location.href).hostname,
      answer: async (status = 200) => { respond(status === 'network' ? new TypeError('Failed to fetch') : new Response('{}', { status })); await closed; },
      die: () => mine.forEach(clearInterval),
    };
  };
  /** Whether that tab gets the rows it asks for. What it is answered agrees with what left. */
  const isServed = async (tab: Tab, patch: Partial<ApiConfig> = {}): Promise<boolean> => {
    const config = { ...baseConfig, baseUrl: 'http://localhost:3000', ...patch };
    const before = reads.length;
    const res = await tab.executeMnemosineRequest(config, 'GET', '/v1/invoices');
    expect(reads.length - before).toBe(res.ok ? 1 : 0);
    expect(res).toMatchObject(res.ok ? { status: 200, data: READ } : { status: 0, data: null, error: tab.SESSION_IS_CLOSING });
    expect(tab.sessionIsClosing(config)).toBe(!res.ok);
    return res.ok;
  };
  const marks = () => Object.keys(window.localStorage).filter((key) => key.includes('clos'));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: new Date('2026-12-30T12:00:00Z') });
    window.localStorage.clear();
    [answers, reads, holdRead] = [[], [], undefined];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') {
        const answer = await new Promise<Response | Error>((done) => answers.push(done));
        if (answer instanceof Error) throw answer;
        return answer;
      }
      reads.push(String(url));
      await holdRead;
      return new Response(JSON.stringify(READ), { status: 200 });
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it.each([200, 500, 'network'] as const)('from the first moment until the server answers %s, also in a tab opened meanwhile', async (status) => {
    const [first, second] = [await newTab(), await newTab()];
    expect(await isServed(second)).toBe(true);
    const closing = close(first);
    expect([await isServed(first), await isServed(second), await isServed(await newTab())]).toEqual([false, false, false]);
    await closing.answer(status);
    expect([await isServed(first), await isServed(second), await isServed(await newTab())]).toEqual([true, true, true]);
    expect(marks()).toEqual([]);
  });

  it('two tabs that close it at once: each asks the server, and the end of one does not free the other', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const tabs = [await newTab(), await newTab(), await newTab()];
      const closings = [close(tabs[0]), close(tabs[1])];
      await closings[order[0]].answer();
      for (const tab of tabs) expect(await isServed(tab)).toBe(false);
      await closings[order[1]].answer();
      for (const tab of tabs) expect(await isServed(tab)).toBe(true);
    }
  });

  it('a slow server holds it for as long as it takes, and a page that died does not hold it for ever', async () => {
    const [first, second] = [await newTab(), await newTab()];
    const slow = close(first);
    vi.advanceTimersByTime(60 * 60_000);
    expect(await isServed(second)).toBe(false);
    slow.die();
    vi.advanceTimersByTime(LIFE - 10_000);
    expect(await isServed(second)).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(await isServed(second)).toBe(true);
    // The mark it left goes with the next closing.
    expect(marks()).toHaveLength(1);
    await close(second).answer();
    expect(marks()).toEqual([]);
  });

  it('a hidden page, whose timers run once a minute, still holds it', async () => {
    const [first, second] = [await newTab(), await newTab()];
    close(first);
    for (let minute = 0; minute < 10; minute++) {
      vi.setSystemTime(Date.now() + 60_000);
      expect(await isServed(second)).toBe(false);
      vi.advanceTimersToNextTimer();
    }
  });

  it('it is of its host, written in any way, and of no other; and a token of this page is not that session', async () => {
    const [first, second] = [await newTab(), await newTab()];
    const closing = close(first);
    for (const baseUrl of ['HTTP://LocalHost:3000/', 'http://localhost', '', 'http://localhost:5173']) expect([baseUrl, await isServed(second, { baseUrl })]).toEqual([baseUrl, false]);
    for (const baseUrl of ['http://other.example', 'http://localhost.example', 'http://my.localhost']) expect([baseUrl, await isServed(second, { baseUrl })]).toEqual([baseUrl, true]);
    expect(await isServed(second, { useGatewayCookie: false })).toBe(true);
    await closing.answer();
  });

  it('what was on its way when it began is not given, and a refusal is', async () => {
    const [first, second] = [await newTab(), await newTab()];
    const config = { ...baseConfig, baseUrl: 'http://localhost:3000' };
    let go!: () => void;
    holdRead = new Promise((done) => { go = done; });
    const [ofTheCookie, ofAToken] = [config, { ...config, useGatewayCookie: false }].map((c) => second.executeMnemosineRequest(c, 'GET', '/v1/invoices'));
    const closing = close(first);
    go();
    expect(await ofTheCookie).toMatchObject({ ok: false, status: 0, data: null, error: second.SESSION_IS_CLOSING });
    expect(await ofAToken).toMatchObject({ ok: true, data: READ });
    await closing.answer();
  });

  it('what is stored is the host, the moment and a random id', async () => {
    const before = Object.keys(window.localStorage);
    const closing = close(await newTab());
    const stored = Object.entries({ ...window.localStorage }).filter(([key]) => !before.includes(key));
    expect(stored).toHaveLength(1);
    expect(stored[0][0]).toMatch(/^console_closing_v1 localhost [0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(stored[0][1]).toBe(String(Date.now()));
    await closing.answer();
    expect({ ...window.localStorage }).toEqual({});
  });

  it.each([
    ['full', () => { vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); }); }],
    ['refused', () => { vi.stubGlobal('localStorage', new Proxy({}, { get: () => { throw new DOMException('no', 'SecurityError'); }, ownKeys: () => { throw new DOMException('no', 'SecurityError'); } })); }],
    ['absent', () => { vi.stubGlobal('localStorage', undefined); }],
  ])('with the storage %s, the page that closes still asks nothing until it ends, and nothing breaks', async (_name, spoil) => {
    spoil();
    const [first, second] = [await newTab(), await newTab()];
    const closing = close(first);
    vi.advanceTimersByTime(60_000);
    expect([await isServed(first), await isServed(second)]).toEqual([false, true]);
    await closing.answer();
    expect(await isServed(first)).toBe(true);
  });

  it('any history of three tabs and two servers: a tab is served when no closing of that server is on its way, nor died a while ago', async () => {
    // A small generator with a fixed seed, so that a failure is always the same one.
    let seed = 20261230;
    const pick = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const SERVERS = ['http://localhost:3000', 'http://other.example'];
    const seenBoth = new Set<boolean>();
    const tabs = [await newTab(), await newTab(), await newTab()];
    /** Those on their way, by tab and server: a tab asks a server once at a time. Of the dead ones, only when. */
    const open = new Map<string, Closing>();
    let died: Array<{ host: string; at: number }> = [];
    for (let step = 0; step < 400; step++) {
      const [t, server] = [pick(3), SERVERS[pick(2)]];
      const key = `${t} ${server}`;
      const closing = open.get(key);
      const what = pick(5);
      if (what === 0 && !closing) open.set(key, close(tabs[t], server));
      else if (what === 1 && closing) { await closing.answer(([200, 500, 'network'] as const)[pick(3)]); open.delete(key); }
      else if (what === 2 && closing) {
        // The page dies with every closing of its own, and another one takes its place.
        for (const [k, c] of open) if (k.startsWith(`${t} `)) { c.die(); died.push({ host: c.host, at: Date.now() }); open.delete(k); }
        tabs[t] = await newTab();
      } else if (what === 3) vi.advanceTimersByTime([1_000, 20_000, 100_000, 200_000][pick(4)]);
      // The last renewal may be up to one turn older than the death: the case says nothing of those seconds.
      const unsure = (host: string) => died.some((d) => d.host === host && Math.abs(Date.now() - d.at - LIFE) <= 5_000);
      died = died.filter((d) => Date.now() - d.at < LIFE + 5_000);
      for (const baseUrl of SERVERS) {
        const host = new URL(baseUrl).hostname;
        if (unsure(host)) continue;
        const free = ![...open.values(), ...died].some((c) => c.host === host);
        for (const tab of tabs) expect([step, host, await isServed(tab, { baseUrl })]).toEqual([step, host, free]);
        seenBoth.add(free);
      }
    }
    expect(seenBoth.size).toBe(2);
  });
});
