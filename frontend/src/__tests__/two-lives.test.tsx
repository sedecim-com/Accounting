import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AppProvider, useApp } from '@/context/AppContext';
import { AccountingPage } from '@/pages/AccountingPage';
import { ApiExplorerPage } from '@/pages/ApiExplorerPage';
import { ProfileApproverPage } from '@/pages/profiles/ProfileApproverPage';
import { ProfileBoardPage } from '@/pages/profiles/ProfileBoardPage';
import { API_CONFIG_STORAGE_KEY, SESSION_IS_CLOSING } from '@/services/mnemosine-api';

// MNE-001-1440: a request has two lives. What its answer says of the access is of its session; its rows are of the
// entity and the sync they were asked for. This is the table of what each answer does, by what is on screen when it
// arrives. Synthetic companies.
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const PERIOD = '33333333-3333-4333-8333-333333333333';
const CLOSE = `/v1/fiscal-periods/${PERIOD}/close-status`;
const operation = (path: string, permissions: string[]) => ({
  id: path, key: `GET ${path}`, method: 'GET', path, summary: path, tag: 'x', dominioCode: '04', risk: 'lectura', writes: '', agentAllowed: true, parameters: [], permissions, linkedFichas: [],
});
const OPERATIONS = [
  operation('/v1/portfolio', ['accounts:read', 'journal_entries:read']), operation('/v1/webhooks', ['settings:manage']),
  operation('/v1/admin/integrations', ['settings:manage']), operation('/v1/invoices', ['invoices:read']),
  operation('/v1/admin/config', ['settings:manage']), operation('/public/v1/verify', []),
];

type Answer = 200 | 401 | 403 | 500 | 'network';
let app: ReturnType<typeof useApp>;
const Probe = () => { app = useApp(); return null; };
/** What the server answers now, by path: it is decided when the request is made, as its session is. */
let says: (path: string) => Answer;
let holds: (path: string) => boolean;
let held: Array<() => void>;
/** Each answer is written with the turn it was asked in, and those that wait to arrive late, as such. */
let turn: string;
let late: (path: string) => boolean;
/** Of these paths the status and the headers arrive, and then the body breaks off or never ends. */
let broken: (path: string) => 'cut' | 'stalled' | undefined;
/** How the server answers a request to close the session, and which paths of the API give nothing. */
let logout: () => Promise<Response>;
let empty: string[];
/** Whether a period has something that blocks its close. */
let blocked: boolean;
const PARTIAL = '{"data":[{"id":"PARTIAL"},';
const partial = (how: 'cut' | 'stalled') =>
  new ReadableStream({
    start: (body) => body.enqueue(new TextEncoder().encode(PARTIAL)),
    pull: (body) => (how === 'cut' ? body.error(new TypeError('terminated')) : new Promise<void>(() => undefined)),
  });

const open = (op?: string) =>
  render(<MemoryRouter initialEntries={[`/herramientas/api?op=${encodeURIComponent(op ?? '')}`]}><AppProvider><Probe />{op && <ApiExplorerPage />}</AppProvider></MemoryRouter>);
/** Everything read for A, with the explorer at that operation when it is the one that asks. */
const start = async (op?: string) => {
  open(op);
  await act(async () => app.syncFromLiveApi());
  expect(seen()).toEqual(all('first'));
};
const sync = () => act(async () => { void app.syncFromLiveApi(); });
const explore = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /Ejecutar en API en Vivo/ })); });
const free = (waiting: Array<() => void>) => act(async () => { waiting.forEach((answer) => answer()); await Promise.resolve(); });
const text = () => document.body.textContent ?? '';
/** What this browser remembers. */
const kept = () => JSON.stringify({ ...window.localStorage });
const remember = (config: object = {}) =>
  window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: A, language: 'es-MX', useGatewayCookie: true, ...config }));
/** The headers of what was asked of the API since that call. */
const askedSince = (from: number) => vi.mocked(fetch).mock.calls.slice(from).filter(([url]) => new URL(String(url), 'http://localhost').pathname.startsWith('/v1/')).map(([, init]) => new Headers(init?.headers));
const calls = () => vi.mocked(fetch).mock.calls.length;

/** Whose are the rows of each list that is on screen. `firm` lists stay from one entity to the next. */
const seen = () => ({
  portfolio: app.entities.map((e) => e.name), webhooks: app.webhooks.map((w) => w.url), integrations: app.integrations.map((i) => i.provider),
  invoices: app.invoices.map((i) => i.invoice_number), close: app.closeStatus.blockers.map((b) => b.label),
});
type Seen = ReturnType<typeof seen>;
const NOTHING: Seen = { portfolio: [], webhooks: [], integrations: [], invoices: [], close: [] };
const all = (when: string, entity = 'A'): Seen => ({
  portfolio: [`${when} A`, `${when} B`], webhooks: [when], integrations: [when], invoices: [`${when} ${entity}`], close: [`${when} ${entity}`],
});
const LIST: Record<string, keyof Seen> = { '/v1/portfolio': 'portfolio', '/v1/webhooks': 'webhooks', '/v1/admin/integrations': 'integrations', '/v1/invoices': 'invoices', [CLOSE]: 'close' };

beforeEach(() => {
  [says, holds, held, turn, late, broken] = [() => 200, () => false, [], 'first', () => false, () => undefined];
  [logout, empty, blocked] = [async () => new Response('{}'), [], true];
  window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: A, language: 'es-MX', useGatewayCookie: true }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = new URL(url, 'http://localhost').pathname;
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (path.startsWith('/kb/')) return reply(path.includes('openapi') ? OPERATIONS : []);
    if (path === '/auth/logout') return logout();
    const [answer, when, breaks] = [says(path), late(path) ? 'late' : turn, broken(path)];
    const name = new Headers(init.headers).get('x-entity-id') === B ? 'B' : 'A';
    if (holds(path)) await new Promise<void>((go) => held.push(go));
    if (answer === 'network') throw new TypeError('Failed to fetch');
    if (breaks) return new Response(partial(breaks), { status: answer });
    if (answer !== 200) return reply({ error: { message: `refused ${answer}` } }, answer);
    if (path === CLOSE) return reply({ data: blocked ? { can_close: false, blocking_issues: [`${when} ${name}`] } : { can_close: true, blocking_issues: [] } });
    const data = {
      '/v1/portfolio': [A, B].map((entity_id, i) => ({ entity_id, name: `${when} ${'AB'[i]}`, is_active: true, current_period: { id: PERIOD, name: `${when} period of the portfolio`, status: 'open' } })),
      '/v1/fiscal-periods': [{ id: PERIOD, period_name: `${when} period of the list`, status: 'open' }],
      '/v1/webhooks': [{ id: 'wh', url: when, events: [], is_active: true }],
      '/v1/admin/integrations': [{ provider: when }],
      '/v1/invoices': [{ id: 'inv', invoice_number: `${when} ${name}`, status: 'paid' }],
    }[empty.includes(path) ? '' : path] ?? [];
    return reply({ data, pagination: { total_count: data.length } });
  }));
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

const REQUESTS: Array<['sync' | 'explorer', string]> = [
  ...['/v1/portfolio', '/v1/webhooks', '/v1/admin/integrations', '/v1/invoices', CLOSE].map((path): ['sync', string] => ['sync', path]),
  ...['/v1/portfolio', '/v1/webhooks', '/v1/admin/integrations', '/v1/invoices', '/v1/admin/config', '/public/v1/verify'].map((path): ['explorer', string] => ['explorer', path]),
];
const ANSWERS: Answer[] = [200, 401, 403, 500, 'network'];
const FIRM = ['portfolio', 'webhooks', 'integrations'];

/** Leaves one request on its way, asked for A in the session of now, with that answer. */
const ask = async (by: 'sync' | 'explorer', path: string, answer: Answer) => {
  await start(by === 'explorer' ? path : undefined);
  turn = 'second';
  late = (asked) => asked === path;
  says = (asked) => (asked === path ? answer : 200);
  holds = (asked) => asked === path;
  await (by === 'sync' ? sync() : explore());
  const waiting = held;
  expect(waiting).toHaveLength(1);
  [says, holds, held, turn, late] = [() => 200, () => false, [], 'next', () => false];
  return () => free(waiting);
};
/** The lists that a refusal of that route takes: its own, and for the explorer those of the only permission it needs. */
const withdrawnBy = (by: 'sync' | 'explorer', path: string): Array<keyof Seen> =>
  by === 'explorer' && (path === '/v1/admin/config' || LIST[path] === 'webhooks' || LIST[path] === 'integrations') ? ['webhooks', 'integrations'] : LIST[path] ? [LIST[path]] : [];

describe('an answer that arrives with something else on screen', { timeout: 120_000 }, () => {
  const other = () => act(async () => app.setActiveEntityId(B));
  const signOut = () => act(async () => { await app.signOut(); });
  const server = () => act(async () => app.updateApiConfig({ baseUrl: 'http://other.example' }));
  // What is done meanwhile, whether the session is the same, and the entity that the next sync reads.
  const MEANWHILE: Array<[string, () => Promise<void>, boolean, string]> = [
    ['another entity', other, true, 'B'],
    ['the session closed', signOut, false, 'A'],
    ['another server', server, false, 'A'],
  ];

  it.each(MEANWHILE.flatMap(([name, change, same, entity]) => REQUESTS.flatMap(([by, path]) => (['before the next sync', 'while it reads', 'after it'] as const).map((when) => [name, by, path, when, change, same, entity] as const))))(
    '%s: of the %s, %s, %s',
    async (_name, by, path, when, change, same, entity) => {
      for (const answer of ANSWERS) {
        const arrive = await ask(by, path, answer);
        await change();
        let rest: Array<() => void> = [];
        if (when !== 'before the next sync') {
          // While it reads: the same list was already answered, and the others are on their way.
          if (when === 'while it reads') holds = (asked) => asked !== path && asked !== '/v1/portfolio' && asked !== CLOSE;
          await sync();
          rest = held;
          [holds, held] = [() => false, []];
        }
        const before = seen();
        await arrive();

        const ended = same && answer === 401 && path.startsWith('/v1/');
        const refused = same && answer === 403 ? withdrawnBy(by, path).filter((list) => FIRM.includes(list)) : [];
        const less = (rows: Seen): Seen => (ended ? NOTHING : { ...rows, ...Object.fromEntries(refused.map((list) => [list, []])) });
        expect([answer, seen()]).toEqual([answer, less(before)]);
        // Whose rows they were, no late one is ever shown, nor the answer itself.
        expect(JSON.stringify(seen()) + text()).not.toContain('late');
        expect(text()).not.toMatch(/HTTP \d/);
        if (ended) expect(text()).toContain('La sesión terminó o ya no es válida');
        if (refused.length > 0) expect(text()).toMatch(/La API ya no te permite leer: (entidades|webhooks|integraciones)/);
        // A sync that was reading goes on: only the end of the session stops it.
        await free(rest);
        if (when !== 'before the next sync') {
          // The last that was said of a list holds: another list of the same permission, still on its way, answers after the refusal.
          const kept = all('next', entity);
          expect([answer, seen()]).toEqual([answer, when === 'after it' || ended ? less(kept) : { ...kept, ...Object.fromEntries(refused.filter((list) => list === LIST[path]).map((list) => [list, []])) }]);
        }
        expect(app.liveSyncing).toBe(false);

        // And the next one, in the session of now, reads everything again. After a 401 no entity is remembered, so it is the first.
        expect([answer, app.apiConfig.entityId, kept().includes(B)]).toEqual([answer, ...(ended ? ['', false] : [app.apiConfig.entityId, entity === 'B'])]);
        turn = 'again';
        await sync();
        expect([answer, seen()]).toEqual([answer, all('again', ended ? 'A' : entity)]);
        cleanup();
        window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: A, language: 'es-MX', useGatewayCookie: true }));
        turn = 'first';
      }
    },
  );
});

describe('an answer that arrives with the same on screen', { timeout: 60_000 }, () => {
  it.each(REQUESTS.filter(([by]) => by === 'sync').flatMap(([, path]) => ANSWERS.flatMap((answer) => (['first', 'last'] as const).map((order) => [path, answer, order] as const))))(
    'of the sync, %s, %s, the %s of all: what it read is there, and a refused or a failed list is not',
    async (path, answer, order) => {
      await start();
      turn = 'next';
      says = (asked) => (asked === path ? answer : 200);
      holds = (asked) => (asked === path) === (order === 'last');
      await sync();
      // The portfolio goes alone, and the state of the close after the rest, whatever is held.
      while (held.length > 0) {
        const waiting = held;
        held = [];
        await free(waiting);
      }
      const read = answer === 401 ? NOTHING : answer === 200 ? all('next') : { ...all('next'), [LIST[path]]: [] };
      expect(seen()).toEqual(read);
      expect(app.liveSyncing).toBe(false);
    },
  );

  it.each(REQUESTS.filter(([by]) => by === 'explorer').flatMap(([, path]) => ANSWERS.map((answer) => [path, answer] as const)))('of the explorer, %s, %s', async (path, answer) => {
    const arrive = await ask('explorer', path, answer);
    await arrive();
    const lost = path.startsWith('/v1/') && (answer === 401 || (answer === 403 && withdrawnBy('explorer', path).length > 0));
    expect(seen()).toEqual(lost ? NOTHING : all('first'));
    expect(text()).toContain(answer === 'network' ? 'HTTP 0' : `HTTP ${answer}`);
  });

  it.each(['its list was read', 'its list is on its way', 'the state of the close is on its way'])('a 403 of the explorer that arrives while a sync reads, and %s: the sync goes on', async (when) => {
    const arrive = await ask('explorer', '/v1/invoices', 403);
    holds = (asked) => (when === 'its list was read' ? asked === '/v1/webhooks' : when === 'its list is on its way' ? asked === '/v1/invoices' : asked === CLOSE);
    await sync();
    const rest = held;
    holds = () => false;
    await arrive();
    expect(seen().invoices).toEqual([]);
    await free(rest);
    // The last that was said of the list is what holds.
    expect(seen()).toEqual(when === 'its list is on its way' ? all('next') : { ...all('next'), invoices: [] });
    expect(app.listReads.invoices).toBe(when === 'its list is on its way' ? 'whole' : 'failed');
  });
});

describe('whose session it is', { timeout: 60_000 }, () => {
  it('a visit to the demo, or to another server and back, is the same session of the cookie', async () => {
    for (const visit of [{ mode: 'demo' }, { baseUrl: 'http://other.example' }] as const) {
      const arrive = await ask('explorer', '/v1/invoices', 401);
      await act(async () => app.updateApiConfig(visit));
      await act(async () => app.updateApiConfig({ mode: 'live', baseUrl: 'http://localhost:3000/', entityId: A }));
      await sync();
      expect(seen()).toEqual(all('next'));
      await arrive();
      expect(seen()).toEqual(NOTHING);
      cleanup();
      turn = 'first';
      window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: A, language: 'es-MX', useGatewayCookie: true }));
    }
  });

  it('one that was closed from the demo, here or in another tab, is not', async () => {
    const elsewhere = () => window.dispatchEvent(new StorageEvent('storage', { key: 'console_signed_out_v1', newValue: JSON.stringify(['localhost', 1]) }));
    for (const close of [() => app.signOut(), elsewhere]) {
      const arrive = await ask('explorer', '/v1/invoices', 401);
      await act(async () => app.updateApiConfig({ mode: 'demo' }));
      const demo = seen();
      await act(async () => { await close(); });
      expect(seen()).toEqual(demo);
      await act(async () => app.updateApiConfig({ mode: 'live', entityId: A }));
      await sync();
      await arrive();
      expect(seen()).toEqual(all('next'));
      cleanup();
      turn = 'first';
      window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: A, language: 'es-MX', useGatewayCookie: true }));
    }
  });

  it('two answers of 401 of one session end it once, and not the one that begins between them', async () => {
    const first = await ask('sync', '/v1/webhooks', 401);
    says = () => 401;
    holds = () => true;
    await act(async () => app.setActiveEntityId(B));
    await sync();
    const second = held;
    [says, holds, held] = [() => 200, () => false, []];
    await first();
    expect(seen()).toEqual(NOTHING);
    await act(async () => app.setActiveEntityId(B));
    await sync();
    expect(seen()).toEqual(all('next', 'B'));
    await free(second);
    expect(seen()).toEqual(all('next', 'B'));
  });

  it('a person with a token: a 401 of the token that is in use ends it with another entity on screen, and one of a token that was replaced does not', async () => {
    window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: A, language: 'es-MX', useGatewayCookie: false }));
    const token = (iat: number) => `x.${btoa(JSON.stringify({ sub: 'ana', iat }))}.firma${iat}`;
    for (const renewed of [false, true]) {
      open('/v1/webhooks');
      await act(async () => app.updateApiConfig({ token: token(1), entityId: A }));
      await sync();
      [says, holds] = [() => 401, () => true];
      await explore();
      const waiting = held;
      [says, holds, held] = [() => 200, () => false, []];
      if (renewed) await act(async () => app.updateApiConfig({ token: token(2) }));
      await act(async () => app.setActiveEntityId(B));
      await sync();
      await free(waiting);
      expect(seen()).toEqual(renewed ? all('first', 'B') : NOTHING);
      cleanup();
    }
  });
});

describe('the first sync, whose portfolio is on screen before the rest', { timeout: 60_000 }, () => {
  const PORTFOLIO = '/v1/portfolio';
  const change = () => act(async () => app.setActiveEntityId(B));
  const explorer = async () => {
    open(PORTFOLIO);
    await screen.findByRole('button', { name: /Ejecutar en API en Vivo/ });
  };
  /** The portfolio read and shown, and the rest on its way: how to let it go. */
  const reading = async () => {
    holds = (path) => path !== PORTFOLIO;
    await sync();
    expect(seen()).toEqual({ ...NOTHING, portfolio: ['first A', 'first B'] });
    const rest = held;
    [holds, held] = [() => false, []];
    return () => free(rest);
  };
  /** What the explorer asks of the portfolio is refused; `arrive` when the case says. */
  const refused = async () => {
    [says, holds] = [() => 403, () => true];
    await explore();
    const waiting = held;
    [says, holds, held] = [() => 200, () => false, []];
    expect(waiting).toHaveLength(1);
    return () => free(waiting);
  };
  const ORDERS: Array<[string, () => Promise<void>, 'A' | 'B', number]> = [
    ['another entity while it reads, and the refusal after it', async () => { const rest = await reading(); await change(); await rest(); await (await refused())(); }, 'B', 0],
    ['another entity while it reads, and then a refusal asked before', async () => { const arrive = await refused(); const rest = await reading(); await change(); await arrive(); await rest(); }, 'B', 0],
    ['a refusal while it reads, and then another entity', async () => { const arrive = await refused(); const rest = await reading(); await arrive(); await change(); await rest(); }, 'B', 0],
    ['a refusal while it reads', async () => { const arrive = await refused(); const rest = await reading(); await arrive(); expect(seen()).toEqual(NOTHING); await rest(); }, 'A', 1],
    ['another entity after it, and then the refusal', async () => { await (await reading())(); await change(); await (await refused())(); }, 'B', 0],
  ];
  it.each(ORDERS)('%s: no entity is left, and no late row enters', async (_name, happens, entity, invoices) => {
    await explorer();
    await happens();
    expect(seen().portfolio).toEqual([]);
    expect(app.activeEntity.name).not.toContain('first');
    expect(app.closeStatus.period_name).not.toContain('portfolio');
    expect(app.listReads.entities).not.toBe('whole');
    expect(seen().invoices).toHaveLength(invoices);
    turn = 'next';
    await sync();
    expect(seen()).toEqual(all('next', entity));
  });

  it('another entity before the portfolio arrives: it is not shown', async () => {
    await explorer();
    holds = () => true;
    await sync();
    await change();
    await free(held);
    expect(seen()).toEqual(NOTHING);
    expect(app.listReads).toEqual({});
  });

  it.each([200, 500] as Answer[])('a refusal while the state of the close is on its way, which answers %s: no name of a period of the portfolio is left', async (close) => {
    await explorer();
    const arrive = await refused();
    [says, holds] = [(path) => (path === CLOSE ? close : 200), (path) => path === CLOSE];
    await sync();
    const rest = held;
    await arrive();
    await free(rest);
    expect(app.closeStatus.period_name).toBe(close === 200 ? 'first period of the list' : 'Sin periodo fiscal sincronizado');
  });
});

describe('an answer whose body does not arrive whole', { timeout: 60_000 }, () => {
  const LISTS_ASKED = ['/v1/portfolio', '/v1/invoices', '/v1/webhooks'];
  it.each(LISTS_ASKED.flatMap((path) => ([401, 403] as const).flatMap((status) => (['cut', 'stalled'] as const).map((how) => [path, status, how] as const))))(
    'the explorer, %s, %s, %s: the refusal holds, and no part of the body is shown',
    async (path, status, how) => {
      await start(path);
      [says, broken] = [() => status, () => how];
      await explore();
      await vi.waitFor(() => expect(text()).toContain(`HTTP ${status}`), { timeout: 10_000 });
      expect(seen()).toEqual(NOTHING);
      expect(text()).not.toMatch(/PARTIAL|HTTP 0/);
    },
  );

  it.each([[200, 'cut'], [500, 'cut']] as const)('the explorer, %s, %s: it says its status, and nothing is withdrawn', async (status, how) => {
    await start('/v1/invoices');
    [says, broken] = [() => status, () => how];
    await explore();
    expect(text()).toContain(`HTTP ${status}`);
    expect(text()).toContain('no llegó completa');
    expect(text()).not.toMatch(/PARTIAL|HTTP 0/);
    expect(seen()).toEqual(all('first'));
  });

  it('the explorer, with no headers: HTTP 0, and nothing is withdrawn', async () => {
    await start('/v1/invoices');
    says = () => 'network';
    await explore();
    expect(text()).toContain('HTTP 0');
    expect(seen()).toEqual(all('first'));
  });

  it.each([[401, 'cut'], [403, 'cut'], [401, 'stalled'], [403, 'stalled']] as const)('of a sync, %s, %s: the refusal of the invoices holds at once', async (status, how) => {
    await start();
    [says, broken] = [(path) => (path === '/v1/invoices' ? status : 200), (path) => (path === '/v1/invoices' ? how : undefined)];
    holds = (path) => path === '/v1/webhooks';
    turn = 'next';
    await sync();
    await vi.waitFor(() => expect(seen()).toEqual(NOTHING), { timeout: 10_000 });
    const rest = held;
    holds = () => false;
    await free(rest);
    await vi.waitFor(() => expect(app.liveSyncing).toBe(false));
    expect(seen()).toEqual(status === 401 ? NOTHING : { ...all('next'), invoices: [] });
  });

  it('of a sync, 500: the invoices are not read, and the rest is', async () => {
    await start();
    [says, broken] = [(path) => (path === '/v1/invoices' ? 500 : 200), (path) => (path === '/v1/invoices' ? 'cut' : undefined)];
    turn = 'next';
    await sync();
    expect(seen()).toEqual({ ...all('next'), invoices: [] });
    expect(app.listReads.invoices).toBe('failed');
  });
});

describe('another tab of this browser closes the session', { timeout: 120_000 }, () => {
  /** Its own memory over the same storage and the same cookie: a copy of the modules, with its own provider. */
  let there: ReturnType<typeof useApp>;
  /** What it wrote for the other tabs: the browser tells of it after it is written, when `tell` says. */
  let notices: Array<{ key: string; newValue: string }>;
  const tell = () => act(async () => { notices.splice(0).forEach((notice) => window.dispatchEvent(new StorageEvent('storage', notice))); });
  const openThere = async () => {
    vi.resetModules();
    const { AppProvider: Provider, useApp: use } = await import('@/context/AppContext');
    const Other = () => { there = use(); return null; };
    render(<Provider><Other /></Provider>);
  };
  /** It starts to close it, and the server takes its time. */
  const closeThere = async () => {
    let answer!: (r: Response) => void;
    logout = () => new Promise((done) => { answer = done; });
    await act(async () => { void there.signOut(); });
    return (status = 200) => act(async () => { answer(new Response('{}', { status })); });
  };
  beforeEach(() => {
    notices = [];
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function setItem(this: Storage, key: string, newValue: string) {
      set.call(this, key, newValue);
      if (key.includes('signed_out')) notices.push({ key, newValue });
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  /** Neither a sync nor the explorer asks anything, and the page says why. */
  const asksNothing = async () => {
    const from = calls();
    await sync();
    expect(text()).toContain(SESSION_IS_CLOSING);
    await explore();
    expect(askedSince(from)).toEqual([]);
    expect(seen()).toEqual(NOTHING);
    expect(app.liveSyncing).toBe(false);
  };

  it.each([200, 500])('between its two notices nothing is read with it, by a sync nor by the explorer, until the server answers %i', async (status) => {
    await start('/v1/invoices');
    await openThere();
    const end = await closeThere();
    await tell();
    expect(seen()).toEqual(NOTHING);
    await asksNothing();
    await end(status);
    await tell();
    expect(seen()).toEqual(NOTHING);
    turn = 'next';
    await sync();
    expect(seen()).toEqual(all('next'));
  });

  it('nor before the first notice comes: the row of a read on its way does not enter', async () => {
    await start('/v1/invoices');
    await openThere();
    [turn, holds] = ['late', (path) => path === '/v1/invoices'];
    await explore();
    const end = await closeThere();
    const from = calls();
    await free(held);
    expect(text()).not.toContain('late A');
    holds = () => false;
    await sync();
    await explore();
    expect(askedSince(from)).toEqual([]);
    expect(text()).not.toContain('late');
    await tell();
    expect(seen()).toEqual(NOTHING);
    await end();
  });

  it('nor in a tab that is opened, or loaded again, meanwhile', async () => {
    await openThere();
    const end = await closeThere();
    for (let load = 0; load < 2; load++) {
      remember();
      open('/v1/invoices');
      await screen.findByRole('button', { name: /Ejecutar en API en Vivo/ });
      await asksNothing();
      cleanup();
    }
    await end();
    remember();
    open('/v1/invoices');
    await sync();
    expect(seen()).toEqual(all('first'));
  });

  it('two tabs that close it at once: this one waits for the other', async () => {
    await start('/v1/invoices');
    await openThere();
    const end = await closeThere();
    logout = async () => new Response('{}');
    await act(async () => { await app.signOut(); });
    await asksNothing();
    await end();
    await sync();
    expect(seen()).toEqual(all('first'));
  });

  it.each([['another server', { baseUrl: 'http://other.example' }], ['a token', { useGatewayCookie: false }]])('a tab with %s goes on as it was', async (_name, own) => {
    await openThere();
    const end = await closeThere();
    remember(own);
    await start('/v1/invoices');
    await tell();
    expect(seen()).toEqual(all('first'));
    turn = 'next';
    await sync();
    expect(seen()).toEqual(all('next'));
    await explore();
    expect(text()).toContain('HTTP 200');
    await end();
    await tell();
    expect(seen()).toEqual(all('next'));
  });
});

describe('a session that ended leaves no entity behind', { timeout: 60_000 }, () => {
  const PATHS = ['/v1/portfolio', '/v1/invoices', '/v1/webhooks', CLOSE];
  const copied = async (): Promise<string> => {
    const write = vi.fn();
    vi.stubGlobal('navigator', Object.assign(Object.create(window.navigator), { clipboard: { writeText: write } }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Copiar curl/ })); });
    return String(write.mock.calls[0][0]);
  };
  const noEntity = async () => {
    expect(seen()).toEqual(NOTHING);
    expect(app.apiConfig.entityId).toBe('');
    expect(kept()).not.toMatch(new RegExp(`${A}|${B}`));
    expect(await copied()).toMatch(/^curl(?![^]*(X-Entity-Id|1111|2222))/);
    [says, broken] = [() => 200, () => undefined];
    const from = calls();
    await explore();
    expect(askedSince(from).map((headers) => headers.get('x-entity-id'))).toEqual([null]);
  };

  it.each(PATHS.flatMap((path) => ([undefined, 'cut', 'stalled'] as const).flatMap((how) => ['', A].map((entityId) => [path, how ?? 'whole', entityId ? 'one chosen' : 'none chosen', how, entityId] as const))))(
    'a sync, 401 on %s, with its body %s and %s before',
    async (path, _body, _before, how, entityId) => {
      remember({ entityId });
      open('/v1/invoices');
      await screen.findByRole('button', { name: /Copiar curl/ });
      [says, broken] = [(asked) => (asked === path ? 401 : 200), (asked) => (asked === path ? how : undefined)];
      await sync();
      await waitFor(() => expect(text()).toContain('La sesión terminó o ya no es válida'), { timeout: 10_000 });
      await waitFor(() => expect(app.liveSyncing).toBe(false), { timeout: 10_000 });
      await noEntity();
    },
  );

  it.each([undefined, 'cut'] as const)('the explorer, 401 with its body %s', async (how) => {
    await start('/v1/invoices');
    [says, broken] = [() => 401, () => how];
    await explore();
    await noEntity();
  });

  it('every way a session ends leaves the same in this browser', async () => {
    const elsewhere = () => window.dispatchEvent(new StorageEvent('storage', { key: 'console_signed_out_v1', newValue: JSON.stringify(['localhost', 1]) }));
    const back = () => window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    const refused = async () => { says = () => 401; await app.syncFromLiveApi(); };
    const left: string[] = [];
    for (const end of [() => app.signOut(), elsewhere, back, refused]) {
      remember();
      await start();
      await act(async () => { await end(); });
      left.push(JSON.stringify([kept(), app.apiConfig, seen(), app.closeStatus, app.activeEntity]));
      cleanup();
      says = () => 200;
    }
    expect(new Set(left).size).toBe(1);
    expect(left[0]).not.toContain(A);
  });

  it('a 401 of a token that was renewed since keeps the entity', async () => {
    remember({ useGatewayCookie: false, entityId: B });
    const token = (iat: number) => `x.${btoa(JSON.stringify({ sub: 'ana', iat }))}.firma${iat}`;
    open('/v1/invoices');
    await act(async () => app.updateApiConfig({ token: token(1) }));
    await sync();
    [says, holds] = [() => 401, () => true];
    await explore();
    await act(async () => app.updateApiConfig({ token: token(2) }));
    await free(held);
    expect(seen()).toEqual(all('first', 'B'));
    expect(app.apiConfig.entityId).toBe(B);
    expect(kept()).toContain(B);
  });
});

describe('what the portfolio says of a period goes with the portfolio', { timeout: 120_000 }, () => {
  const PORTFOLIO = '/v1/portfolio';
  /** The three pages that name the period, beside the explorer that is refused. */
  const openPages = async () => {
    render(<MemoryRouter initialEntries={[`/?op=${encodeURIComponent(PORTFOLIO)}`]}><AppProvider><Probe /><AccountingPage /><ProfileApproverPage /><ProfileBoardPage /><ApiExplorerPage /></AppProvider></MemoryRouter>);
    fireEvent.click(screen.getByRole('tab', { name: /Diagnóstico de cierre/ }));
    fireEvent.click(screen.getByRole('tab', { name: /Borradores IA/ }));
    await screen.findByRole('button', { name: /Ejecutar en API en Vivo/ });
  };
  /** The report to the board, as its file says it. */
  const file = async (): Promise<string> => {
    const blobs: Blob[] = [];
    URL.createObjectURL = (blob) => (blobs.push(blob as Blob), 'blob:x');
    URL.revokeObjectURL = () => undefined;
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole('button', { name: /Descargar Board Pack/ }));
    click.mockRestore();
    return new Promise((done) => {
      const reader = new FileReader();
      reader.onload = () => done(String(reader.result));
      reader.readAsText(blobs[0]);
    });
  };
  const everywhere = async () => [text(), await file(), JSON.stringify([app.closeStatus.period_name, app.closeStatus.period_status])].join('\n');

  beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));

  it.each(
    (['before', 'after'] as const).flatMap((when) => (['another entity', 'the same entity'] as const).flatMap((entity) => ([200, 500] as const).flatMap((close) => [true, false].flatMap((block) => [true, false].map((named) => [when, entity, close, block, named] as const))))),
  )('a 403 %s the diagnosis, asked with %s on screen; the close answers %i, blocked: %s, and the list of periods names it: %s', async (when, entity, close, block, named) => {
    [blocked, empty] = [block, named ? [] : ['/v1/fiscal-periods']];
    await openPages();
    await sync();
    expect(await everywhere()).toContain('first period of the portfolio');

    // The explorer asks for the portfolio, which will be refused, and the answer waits.
    [says, holds] = [() => 403, () => true];
    await explore();
    const refusal = held;
    [says, holds, held, turn] = [(path) => (path === CLOSE ? close : 200), () => false, [], 'second'];
    if (entity === 'another entity') await act(async () => app.setActiveEntityId(B));
    holds = (path) => when === 'before' && path === CLOSE;
    await sync();
    const diagnosis = held;
    holds = () => false;
    if (when === 'after') expect(await everywhere()).toContain('second period of the portfolio');
    await free(refusal);
    await free(diagnosis);

    expect(seen().portfolio).toEqual([]);
    const said = await everywhere();
    expect(said).not.toContain('of the portfolio');
    expect(said).not.toContain(PERIOD);
    // The rest of the diagnosis is of its own route, and stays with the entity it was read for.
    const isLeft = close === 200 && (entity === 'another entity' || when === 'before');
    expect(app.closeStatus).toMatchObject(
      isLeft
        ? { period_name: named ? 'second period of the list' : '(nombre no leído)', period_status: named ? 'open' : '—', can_close: !block }
        : { period_name: 'Sin periodo fiscal sincronizado', period_status: '', can_close: false },
    );
    expect(seen().close).toEqual(isLeft && block ? [`second ${entity === 'another entity' ? 'B' : 'A'}`] : []);
    if (isLeft) expect(said).toContain(`${block ? 'cierre definitivo de' : 'Periodo'} ${app.closeStatus.period_name}`);

    // And with the portfolio read again, its name is back.
    [says, turn] = [() => 200, 'third'];
    await sync();
    expect(await everywhere()).toContain('third period of the portfolio');
  });

  it('without the portfolio no currency, framework nor jurisdiction is put in its place, in the page nor in the file', async () => {
    await openPages();
    says = (path) => (path === PORTFOLIO ? 403 : 200);
    await sync();
    expect(seen()).toEqual({ ...all('first'), portfolio: [] });
    expect(app.activeEntity).toMatchObject({ entity_id: '', currency: '', gaap: '', jurisdiction: '' });
    expect(await file()).not.toMatch(/MXN|NIF/);
  });

  it('a portfolio that moved to another period does not name the diagnosis of the one before', async () => {
    empty = ['/v1/fiscal-periods'];
    await openPages();
    await sync();
    const other = PERIOD.replaceAll('3', '4');
    const real = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const response = await real(url, init);
      return String(url).endsWith(PORTFOLIO) ? new Response((await response.text()).replaceAll(PERIOD, other)) : response;
    });
    [turn, holds] = ['next', (path) => path !== PORTFOLIO];
    await sync();
    expect(seen().portfolio).toEqual(['next A', 'next B']);
    expect(app.closeStatus.period_name).toBe('(nombre no leído)');
    await free(held);
  });
});
