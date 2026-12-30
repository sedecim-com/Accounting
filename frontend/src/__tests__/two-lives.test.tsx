import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AppProvider, useApp } from '@/context/AppContext';
import { ApiExplorerPage } from '@/pages/ApiExplorerPage';
import { API_CONFIG_STORAGE_KEY } from '@/services/mnemosine-api';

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
  [says, holds, held, turn, late] = [() => 200, () => false, [], 'first', () => false];
  window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: A, language: 'es-MX', useGatewayCookie: true }));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = new URL(url, 'http://localhost').pathname;
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (path.startsWith('/kb/')) return reply(path.includes('openapi') ? OPERATIONS : []);
    if (path === '/auth/logout') return reply({});
    const [answer, when] = [says(path), late(path) ? 'late' : turn];
    const name = new Headers(init.headers).get('x-entity-id') === B ? 'B' : 'A';
    if (holds(path)) await new Promise<void>((go) => held.push(go));
    if (answer === 'network') throw new TypeError('Failed to fetch');
    if (answer !== 200) return reply({ error: { message: `refused ${answer}` } }, answer);
    if (path === CLOSE) return reply({ data: { can_close: false, blocking_issues: [`${when} ${name}`] } });
    const data = {
      '/v1/portfolio': [A, B].map((entity_id, i) => ({ entity_id, name: `${when} ${'AB'[i]}`, is_active: true, current_period: { id: PERIOD, name: 'x', status: 'open' } })),
      '/v1/fiscal-periods': [{ id: PERIOD, period_name: 'x', status: 'open' }],
      '/v1/webhooks': [{ id: 'wh', url: when, events: [], is_active: true }],
      '/v1/admin/integrations': [{ provider: when }],
      '/v1/invoices': [{ id: 'inv', invoice_number: `${when} ${name}`, status: 'paid' }],
    }[path] ?? [];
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

        // And the next one, in the session of now, reads everything again.
        turn = 'again';
        await sync();
        expect([answer, seen()]).toEqual([answer, all('again', entity)]);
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
