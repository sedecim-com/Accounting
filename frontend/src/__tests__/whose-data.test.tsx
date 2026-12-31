import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '@/App';
import { API_CONFIG_STORAGE_KEY, SESSION_IS_CLOSING } from '@/services/mnemosine-api';

// MNE-001-1440: what the API answered for one entity, or in one session, does not outlive it in any page.
// The console as it is served: its routes, its entity selector and its settings.
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const entity = (entity_id: string, name: string) => ({
  entity_id, name, jurisdiction: 'MX', gaap: 'NIF', currency: 'MXN', is_active: true, current_period: null,
  ended_open_periods: 0, pending_drafts: 0, pending_questions: 0,
});
const invoiceOf = (id: string) => ({
  id: `inv-${id}`, invoice_number: 'F-1', customer_name: `Cliente de ${id === A ? 'A' : 'B'}`, invoice_date: '2026-12-01T00:00:00.000Z', due_date: '2026-12-31T00:00:00.000Z',
  subtotal: '100.0000', tax_amount: '16.0000', total_amount: '116.0000', amount_due: '0.0000', currency_code: 'MXN', status: 'paid', cfdi_status: null,
});
const LIST_INVOICES = {
  id: 'op-invoices', key: 'GET /v1/invoices', method: 'GET', path: '/v1/invoices', summary: 'List invoices', tag: 'invoices', dominioCode: '04',
  risk: 'lectura', writes: '', agentAllowed: true, parameters: [], permissions: [], linkedFichas: [],
};

let logout: () => Promise<Response>;
/** Every request that reached a server, with its origin. */
let asked: string[];
/** Reads of /v1 held back until the case lets them go; the portfolio always answers. */
let held: Array<() => void> | undefined;
const text = () => document.body.textContent ?? '';

const open = async (path: string) => {
  window.history.pushState({}, '', path);
  render(<App />);
  await waitFor(() => expect(text()).toContain('Avance de sólo consulta'));
};
/** The sync button of the header has no name of its own: its tooltip names it. */
const sync = () => act(async () => { fireEvent.click(screen.getByLabelText(/Sincronizar datos desde Mnemosine/i)); });
const choose = async (name: string) => {
  const selector = screen.getAllByRole('combobox', { hidden: true }).find((c) => c.textContent?.includes('Entidad '))!;
  fireEvent.mouseDown(selector);
  await act(async () => { fireEvent.click(screen.getByRole('option', { name: new RegExp(name) })); });
};
const go = (path: string) => act(async () => { window.history.pushState({}, '', path); window.dispatchEvent(new PopStateEvent('popstate')); });
const ask = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /Ejecutar en API en Vivo/ })); });
const letGo = () => act(async () => { const waiting = held ?? []; held = undefined; waiting.forEach((answer) => answer()); await Promise.resolve(); });

beforeEach(() => {
  held = undefined;
  asked = [];
  logout = async () => new Response('{}', { status: 200 });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const { origin, pathname: path } = new URL(url, 'http://localhost');
    if (!path.startsWith('/kb/')) asked.push(`${origin}${path}`);
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path.startsWith('/kb/')) return answer(path.includes('openapi') ? [LIST_INVOICES] : []);
    if (path === '/auth/logout') return logout();
    if (path === '/v1/portfolio') return answer({ data: [entity(A, 'Entidad A'), entity(B, 'Entidad B')] });
    const id = new Headers(init.headers).get('x-entity-id') ?? '';
    if (held) await new Promise<void>((free) => held!.push(free));
    return answer({ data: path === '/v1/invoices' ? [invoiceOf(id)] : [] });
  }));
  window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: A, language: 'es-MX', useGatewayCookie: true }));
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe('another entity on screen', { timeout: 60_000 }, () => {
  it('the API explorer no longer shows what it answered for the previous one', async () => {
    await open('/herramientas/api');
    await sync();
    await ask();
    expect(text()).toContain('Cliente de A');
    await choose('Entidad B');
    expect(text()).not.toContain('Cliente de A');
    expect(text()).not.toContain('HTTP 200');
    await ask();
    expect(text()).toContain('Cliente de B');
  });

  it('nor takes an answer for the previous one that arrives late', async () => {
    await open('/herramientas/api');
    await sync();
    held = [];
    await ask();
    expect(held).toHaveLength(1);
    await choose('Entidad B');
    await letGo();
    expect(text()).not.toContain('Cliente de A');
  });

  it('a document that was open is closed', async () => {
    await open('/comercial');
    await sync();
    fireEvent.click(screen.getByRole('button', { name: /CFDI\/PDF/i }));
    expect(screen.getByRole('dialog').textContent).toContain('Cliente de A');
    await choose('Entidad B');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(text()).not.toContain('Cliente de A');
  });
});

describe('the session is closed', { timeout: 60_000 }, () => {
  const signOut = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /Cerrar sesión/ })); });
  const nothingLeft = async () => {
    for (const path of ['/comercial', '/herramientas/api']) {
      await go(path);
      expect(text()).not.toMatch(/Cliente de|Entidad A|Entidad B/);
    }
    await go('/comercial');
    expect(screen.queryByRole('button', { name: /CFDI\/PDF/i })).toBeNull();
  };

  it('and neither the portfolio nor an invoice is left, so there is nothing to print', async () => {
    await open('/comercial');
    await sync();
    expect(text()).toContain('Cliente de A');
    await go('/ajustes');
    await signOut();
    expect(text()).toContain('Sesión HttpOnly cerrada');
    await nothingLeft();
  });

  it('also when the server refuses to close it or cannot be reached', async () => {
    for (const fails of [async () => new Response('{}', { status: 500 }), async () => { throw new Error('no network'); }]) {
      logout = fails;
      await open('/comercial');
      await sync();
      await go('/ajustes');
      await signOut();
      expect(text()).toContain('No se pudo cerrar sesión');
      await nothingLeft();
      cleanup();
    }
  });

  /** The server does not answer the logout until the case says so, and how. */
  const slowLogout = () => {
    let answer!: (r: Response) => void;
    logout = () => new Promise((done) => { answer = done; });
    return (status = 200) => act(async () => { answer(new Response('{}', { status })); });
  };

  it.each(['before', 'after'])('and a read that was on its way fills nothing in, whether it ends %s the server closes it', async (order) => {
    await open('/ajustes');
    await sync();
    held = [];
    await sync();
    expect(held.length).toBeGreaterThan(10);
    const close = slowLogout();
    await signOut();
    if (order === 'before') {
      await letGo();
      await nothingLeft();
      await close();
    } else {
      await close();
      await nothingLeft();
      await letGo();
    }
    await nothingLeft();
  });

  it.each([200, 500])('nothing is asked with it from the first click until the server answers %i', async (status) => {
    await open('/ajustes');
    await sync();
    const close = slowLogout();
    await signOut();
    const before = asked.length;
    await sync();
    expect(text()).toContain(SESSION_IS_CLOSING);
    await nothingLeft();
    await go('/herramientas/api');
    await ask();
    expect(text()).toContain(SESSION_IS_CLOSING);
    expect(asked.slice(before)).toEqual([]);
    await nothingLeft();
    await close(status);
    await nothingLeft();
    await sync();
    await go('/comercial');
    expect(text()).toContain('Cliente de A');
  });

  it('two clicks ask the server once, and nothing is read until it answers', async () => {
    await open('/ajustes');
    await sync();
    const close = slowLogout();
    await signOut();
    await signOut();
    expect(asked.filter((url) => url.endsWith('/auth/logout'))).toHaveLength(1);
    await sync();
    await nothingLeft();
    await close();
    await nothingLeft();
  });

  it('what another server answered in the meantime stays on screen when the first one ends', async () => {
    await open('/ajustes');
    await sync();
    const close = slowLogout();
    await signOut();
    await act(async () => { fireEvent.change(screen.getByDisplayValue('http://localhost:3000'), { target: { value: 'http://other.example:3000' } }); });
    const before = asked.length;
    await sync();
    expect(new Set(asked.slice(before).map((url) => new URL(url).origin))).toEqual(new Set(['http://other.example:3000']));
    await go('/comercial');
    expect(text()).toContain('Cliente de A');
    await close();
    expect(text()).toContain('Cliente de A');
    // And back on the first one, however its address is written, nothing of the session that ended is left.
    await go('/ajustes');
    await act(async () => { fireEvent.change(screen.getByDisplayValue('http://other.example:3000'), { target: { value: 'http://localhost:3000/' } }); });
    await nothingLeft();
  });

  // The console is served from localhost itself: with an empty base it asks its own host. The port and the
  // scheme are no other session either, since the browser sends the cookie of the session to its host.
  it.each([
    ['http://localhost:3000', 'http://localhost:3000/'],
    ['http://localhost:3000', 'HTTP://LocalHost:3000/'],
    ['http://localhost:3000', ''],
    ['', 'http://localhost:3000'],
    ['', window.location.origin.toUpperCase()],
    ['http://localhost', 'http://localhost:80'],
    ['http://localhost:5173', 'http://localhost:3001'],
  ])('the address of the server (%j) written another way (%j) does not open it again while it closes', async (first, other) => {
    window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: first, entityId: A, language: 'es-MX', useGatewayCookie: true }));
    await open('/ajustes');
    await sync();
    const close = slowLogout();
    await signOut();
    await act(async () => { fireEvent.change(screen.getByLabelText(/Base URL|URL base/i), { target: { value: other } }); });
    const before = asked.length;
    await sync();
    await nothingLeft();
    await go('/herramientas/api');
    await ask();
    expect(text()).toContain(SESSION_IS_CLOSING);
    expect(asked.slice(before)).toEqual([]);
    await nothingLeft();
    await close();
    await nothingLeft();
    expect(asked.slice(before)).toEqual([]);
  });

  it('the same person, or another one, reads again after it', async () => {
    await open('/ajustes');
    await sync();
    await signOut();
    await sync();
    await go('/comercial');
    expect(text()).toContain('Cliente de A');
  });
});
