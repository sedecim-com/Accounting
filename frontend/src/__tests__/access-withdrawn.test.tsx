import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '@/App';
import { AppProvider, useApp } from '@/context/AppContext';
import { CommercialPage } from '@/pages/CommercialPage';
import { API_CONFIG_STORAGE_KEY, personOf } from '@/services/mnemosine-api';

// MNE-001-1440: when the access is withdrawn, what was read with it is no longer available: neither the rows nor
// the counters, an open document, its PDF, a form or an answer that quotes them. Synthetic people and companies.
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const PERIOD = '33333333-3333-4333-8333-333333333333';
const amounts = { subtotal: '100.0000', tax_amount: '16.0000', total_amount: '116.0000', amount_due: '0.0000', currency_code: 'MXN' };
const days = { invoice_date: '2026-12-01T00:00:00.000Z', bill_date: '2026-12-01T00:00:00.000Z', due_date: '2026-12-31T00:00:00.000Z' };
/** What each company holds. Every datum carries «SECRETO» and its letter, so any copy of it is found in the page. */
const rowsOf = (id: string): Record<string, unknown[]> => {
  const s = `SECRETO-${id === A ? 'A' : 'B'}`;
  return {
    '/v1/accounts': [{ id: 'acc-1', code: '6015', name: `${s} cuenta`, account_type: 'expense', is_active: true }],
    '/v1/journal-entries': [{ id: 'je-1', entry_number: `${s}-JE`, entry_date: '2026-12-15T00:00:00.000Z', description: `${s} asiento`, status: 'posted', total_debits: '1.0000', total_credits: '1.0000' }],
    '/v1/customers': [{ id: 'cus-1', company_name: `${s} cliente`, tax_id: 'CLI190202BB2', tax_id_type: 'rfc', currency_code: 'MXN', is_active: true }],
    '/v1/vendors': [{ id: 'ven-1', company_name: `${s} proveedor`, tax_id: 'PRD180303CC3', tax_id_type: 'rfc', currency_code: 'MXN', is_active: true }],
    '/v1/invoices': [{ id: 'inv-1', invoice_number: `${s}-F1`, customer_id: 'cus-1', customer_name: `${s} comprador`, status: 'paid', cfdi_status: null, ...days, ...amounts }],
    '/v1/bills': [{ id: 'bill-1', bill_number: `${s}-B1`, vendor_id: 'ven-1', vendor_name: `${s} vendedor`, status: 'posted', ...days, ...amounts }],
    '/v1/xml/pre-registrations': [{ id: 'pre-1', cfdi_uuid: `${s}-UUID`, document_type: 'bill', emisor_rfc: 'PRV190101AA1', emisor_nombre: `${s} emisor`, document_date: '2026-12-15T00:00:00.000Z', status: 'ready', requires_approval: true, approval_status: 'pending', lines: [], ...amounts }],
    '/v1/xml/processing-rules': [{ id: 'rule-1', rule_name: `${s} regla`, conditions: {}, actions: {}, is_active: true }],
    '/v1/payroll/employees': [{ id: 'emp-1', employee_number: 'E-1', first_name: s, last_name: 'persona', hire_date: '2025-01-06T00:00:00.000Z', status: 'active', country_code: 'MX', annual_salary: '1.00', currency_code: 'MXN' }],
    '/v1/payroll/pay-periods': [{ id: 'pp-1', period_start: '2026-12-16T00:00:00.000Z', period_end: '2026-12-31T00:00:00.000Z', pay_date: '2026-12-31T00:00:00.000Z' }],
    '/v1/ai/drafts': [{ id: 'draft-1', status: 'pending_review', ai_confidence: '0.90', ai_reasoning: `${s} razón`, created_at: '2026-12-15T10:00:00.000Z', payload: { entry_date: '2026-12-15', description: `${s} borrador`, lines: [] } }],
    '/v1/ai/questions': [{ id: 'q-1', status: 'pending', question: `${s} pregunta`, context: s, created_at: '2026-12-15T10:00:00.000Z' }],
    '/v1/webhooks': [{ id: 'wh-1', url: `https://${s}.example.test/`, events: ['x'], is_active: true }],
    '/v1/admin/integrations': [{ provider: 'pac', name: `${s} integración`, category: 'x', status: 'ok', description: s }],
  };
};
const LISTS = Object.keys(rowsOf(A));
const entity = (entity_id: string) => {
  const s = `SECRETO-${entity_id === A ? 'A' : 'B'}`;
  return {
    entity_id, name: `${s} entidad`, rfc: 'EAA200101AB1', jurisdiction: 'MX', gaap: 'NIF', currency: 'MXN', is_active: true,
    current_period: { id: PERIOD, name: `${s} periodo`, status: 'open' }, ended_open_periods: 0, pending_drafts: 1, pending_questions: 1,
  };
};
const operation = (id: string, path: string, parameters: unknown[] = []) => ({
  id, key: `GET ${path}`, method: 'GET', path, summary: id, tag: 'x', dominioCode: '04', risk: 'lectura', writes: '', agentAllowed: true, parameters, permissions: [], linkedFichas: [],
});
const OPERATIONS = [
  operation('op-invoices', '/v1/invoices', [{ name: 'customer_id', in: 'query', required: false }]),
  operation('op-invoice', '/v1/invoices/{id}', [{ name: 'id', in: 'path', required: true }]),
  operation('op-config', '/v1/admin/config'),
];

/** Of the person whose session the browser holds: the companies, and what the API answers instead of a list. */
let companies: string[];
type Refusal = number | 'network';
let refuses: (path: string, authorization: string) => Refusal | undefined;
/** The answers of these paths wait until the case lets them go. */
let holds: (path: string) => boolean;
let held: Array<() => void>;
/** Lists the API answers empty: read, with nothing in them. */
let empty: string[];
let sent: RequestInit[];

const text = () => document.body.textContent ?? '';
const html = () => document.documentElement.outerHTML;
/** Where that datum is found, with what is around it, so a failure reads in a line. */
const found = (datum: string | RegExp) => html().match(new RegExp(`.{0,40}(?:${typeof datum === 'string' ? datum : datum.source}).{0,40}`, 'g')) ?? [];
const nothingOf = (letter: string) => expect(found(`SECRETO-${letter}`)).toEqual([]);
const press = (name: RegExp, at = 0) => act(async () => { fireEvent.click(screen.getAllByRole('button', { name })[at]); });
const sync = () => act(async () => { fireEvent.click(screen.getByLabelText(/Sincronizar datos desde Mnemosine/i)); });
const go = (path: string) => act(async () => { window.history.pushState({}, '', path); window.dispatchEvent(new PopStateEvent('popstate')); });
const tab = (name: RegExp) => fireEvent.click(screen.getByRole('tab', { name }));
const letGo = () => act(async () => { const waiting = held; held = []; holds = () => false; waiting.forEach((answer) => answer()); await Promise.resolve(); });
const remember = (config: object = {}) =>
  window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: A, language: 'es-MX', useGatewayCookie: true, ...config }));
const open = async (path: string) => {
  window.history.pushState({}, '', path);
  render(<App />);
  await waitFor(() => expect(text()).toContain('Avance de sólo consulta'));
};
/** The page with the company A read. */
const read = async (path: string) => {
  await open(path);
  await sync();
  expect(found('SECRETO-A entidad')).not.toEqual([]);
};
const everywhere = (refusal: Refusal) => () => refusal;
const only = (refusal: Refusal, ...paths: string[]) => (path: string) => (paths.includes(path) ? refusal : undefined);

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  companies = [A];
  refuses = () => undefined;
  holds = () => false;
  held = [];
  empty = [];
  sent = [];
  remember();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = new URL(url, 'http://localhost').pathname;
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (path.startsWith('/kb/')) return answer(path.includes('openapi') ? OPERATIONS : []);
    sent.push(init);
    const headers = new Headers(init.headers);
    const refusal = refuses(path, headers.get('authorization') ?? '');
    const theirs = companies;
    if (holds(path)) await new Promise<void>((free) => held.push(free));
    if (path === '/auth/logout') return answer({});
    if (refusal === 'network') throw new TypeError('Failed to fetch');
    if (refusal) return answer({ error: { message: `refused ${refusal}` } }, refusal);
    if (path === '/v1/portfolio') return answer({ data: theirs.map(entity) });
    const id = headers.get('x-entity-id') || theirs[0];
    if (path.endsWith('/close-status')) return answer({ data: { can_close: false, blocking_issues: [`SECRETO-${id === A ? 'A' : 'B'} bloqueo`] } });
    const data = path === '/v1/fiscal-periods' || empty.includes(path) ? [] : (rowsOf(id)[path] ?? { id: `${path} SECRETO-A` });
    return answer({ data, pagination: { total_count: Array.isArray(data) ? data.length : 1 } });
  }));
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the next sync is refused, or fails', { timeout: 60_000 }, () => {
  const LOST: Array<[string, () => (path: string) => Refusal | undefined]> = [
    ['401 on everything', () => everywhere(401)],
    ['401 on the invoices only', () => only(401, '/v1/invoices')],
    ['401 on the last answer', () => only(401, `/v1/fiscal-periods/${PERIOD}/close-status`)],
    ['403 on everything', () => everywhere(403)],
    ['403 on the invoices only', () => only(403, '/v1/invoices')],
    ['500 on the invoices only', () => only(500, '/v1/invoices')],
    ['500 on everything', () => everywhere(500)],
    ['no network', () => everywhere('network')],
  ];
  it.each(LOST.flatMap(([name, refusal]) => [['open', name, refusal], ['closed', name, refusal]] as const))('with the view %s, %s: no invoice, no view, no PDF and no count is left', async (view, _name, refusal) => {
    const exported = vi.fn(() => 'blob:x');
    URL.createObjectURL = exported;
    await read('/comercial');
    expect(text()).toContain('Facturas clientes (1)');
    if (view === 'open') {
      await press(/CFDI\/PDF/);
      expect(screen.getByRole('dialog').textContent).toContain('SECRETO-A-F1');
    }
    refuses = refusal();
    await sync();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(found('SECRETO-A-F1')).toEqual([]);
    expect(found('SECRETO-A comprador')).toEqual([]);
    expect(screen.queryByRole('button', { name: /CFDI\/PDF|Exportar CFDI a PDF/, hidden: true })).toBeNull();
    expect(text()).toContain('Facturas clientes (—)');
    expect(text()).toMatch(/No se pudo leer: [^.]*facturas de clientes/);
    expect(exported).not.toHaveBeenCalled();
  });

  it.each(['401', '403', '500', 'network'])('%s on everything leaves nothing in any page, nor in the header', async (refusal) => {
    await read('/');
    refuses = everywhere(refusal === 'network' ? refusal : Number(refusal));
    await sync();
    for (const path of ['/', '/comercial', '/fiscal', '/contabilidad', '/informes', '/bancos', '/activos', '/nomina', '/administracion', '/asistencia-ia', '/perfil/capturista', '/perfil/configurador', '/perfil/ingesta-ocr', '/perfil/ejecutivo', '/perfil/consejo', '/perfil/autorizador', '/ajustes', '/herramientas/api']) {
      await go(path);
      for (const each of screen.queryAllByRole('tab')) { fireEvent.click(each); nothingOf('A'); }
      nothingOf('A');
    }
  });

  // Every page that keeps a copy, a name or an id of a row while a dialog is open.
  const CONFIRM = /SECRETO-A/;
  it.each([
    ['a bill, in Commercial', '/comercial', '/v1/bills', async () => { tab(/Facturas proveedores/); await press(/CFDI\/PDF/); }],
    ['a received CFDI, in Fiscal', '/fiscal', '/v1/xml/pre-registrations', () => press(/Ver CFDI/)],
    ['a received CFDI, in Audit', '/perfil/ejecutivo', '/v1/xml/pre-registrations', async () => { tab(/CFDI y facturas/); await press(/^Ver$/); }],
    ['an invoice, in Audit', '/perfil/ejecutivo', '/v1/invoices', async () => { tab(/CFDI y facturas/); await press(/^Ver$/, 1); }],
    ['an account being edited', '/contabilidad', '/v1/accounts', () => press(/Editar cuenta/)],
    ['a draft being rejected', '/perfil/autorizador', '/v1/ai/drafts', async () => { tab(/IA/); await press(/Rechazar/); }],
  ])('403 on its list closes %s', async (_name, path, list, openIt) => {
    await read(path);
    await openIt();
    const dialog = screen.getByRole('dialog');
    expect([dialog.textContent, ...Array.from(dialog.querySelectorAll('input'), (i) => i.value)].join(' ')).toMatch(CONFIRM);
    refuses = only(403, list);
    await sync();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    refuses = () => undefined;
    await sync();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('an open document whose row is no longer in the list closes, and does not open again by itself', async () => {
    await read('/comercial');
    await press(/CFDI\/PDF/);
    expect(screen.getByRole('dialog')).toBeTruthy();
    empty = ['/v1/invoices'];
    await sync();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(text()).toContain('Facturas clientes (0)');
    empty = [];
    await sync();
    expect(text()).toContain('Facturas clientes (1)');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('403 on the customers takes their RFC off the invoice, which is still read', async () => {
    await read('/comercial');
    await press(/CFDI\/PDF/);
    expect(screen.getByRole('dialog').textContent).toContain('CLI190202BB2');
    refuses = only(403, '/v1/customers');
    await sync();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(text()).toContain('SECRETO-A-F1');
    expect(found('CLI190202BB2')).toEqual([]);
    expect(found('SECRETO-A entidad')).not.toEqual([]);
  });

  it.each([403, 500])('%i on the portfolio: an invoice that can still be read names no company as its issuer', async (status) => {
    await read('/comercial');
    refuses = only(status, '/v1/portfolio');
    await sync();
    expect(found('SECRETO-A entidad')).toEqual([]);
    await press(/CFDI\/PDF/);
    const said = screen.getByRole('dialog').textContent ?? '';
    expect(said).toContain('SECRETO-A-F1');
    expect(said).not.toMatch(/Sin entidad|EAA200101AB1/);
    expect(said).toContain('RFC Emisor: No informado');
  });

  it.each([[401, '/v1/portfolio'], [401, '/v1/customers'], [403, '/v1/portfolio'], [403, '/v1/invoices']])('%i on %s takes effect at once, while the others have not answered', async (status, path) => {
    await read('/comercial');
    await press(/CFDI\/PDF/);
    refuses = only(status, path);
    holds = (asked) => asked !== path && asked !== '/v1/portfolio';
    await sync();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(found('SECRETO-A-F1')).toEqual([]);
    await letGo();
    if (status === 401) nothingOf('A');
    else expect(found(path === '/v1/invoices' ? 'SECRETO-A entidad' : 'SECRETO-A-F1')).not.toEqual([]);
  });
});

describe('another person, with the cookie of the same browser', { timeout: 60_000 }, () => {
  it('of another organisation: nothing of the first one is left, also while hers is being read or when it fails', async () => {
    for (const second of ['read', 'fails'] as const) {
      await read('/administracion');
      tab(/Webhooks salientes/);
      expect(found('SECRETO-A.example.test')).not.toEqual([]);
      companies = [B];
      holds = (path) => path !== '/v1/portfolio';
      await sync();
      nothingOf('A');
      expect(found('SECRETO-B entidad')).not.toEqual([]);
      if (second === 'fails') {
        await letGo();
        refuses = only('network', ...LISTS);
        await sync();
        tab(/Webhooks salientes/);
        expect(found('SECRETO-B.example.test')).toEqual([]);
      } else {
        await letGo();
        tab(/Webhooks salientes/);
        expect(found('SECRETO-B.example.test')).not.toEqual([]);
      }
      nothingOf('A');
      cleanup();
      companies = [A];
      refuses = () => undefined;
      remember();
    }
  });

  it('who has no company sees none', async () => {
    await read('/comercial');
    companies = [];
    refuses = only(403, ...LISTS);
    await sync();
    nothingOf('A');
  });

  it('a page the browser brings back as it was, after somebody signed in, starts empty', async () => {
    await read('/comercial');
    await press(/CFDI\/PDF/);
    await act(async () => { window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    nothingOf('A');
  });
});

describe('the session is closed', { timeout: 60_000 }, () => {
  it('and this browser keeps nothing of it: no company, no token, no copy of an answer', async () => {
    await read('/ajustes');
    expect(JSON.stringify(window.localStorage)).toContain(A);
    await press(/Cerrar sesión/);
    nothingOf('A');
    expect(JSON.stringify({ ...window.localStorage })).not.toMatch(new RegExp(`${A}|SECRETO`));
    expect(window.sessionStorage).toHaveLength(0);
    expect(sent.filter((init) => init.method === 'GET').every((init) => init.cache === 'no-store')).toBe(true);
  });

  it('in another tab: this one drops it too, unless it is of another server or has its own token', async () => {
    const written: string[] = [];
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function setItem(this: Storage, key: string, value: string) {
      if (key.includes('signed_out')) written.push(JSON.stringify({ key, value }));
      set.call(this, key, value);
    });
    await read('/ajustes');
    await press(/Cerrar sesión/);
    expect(written.length).toBeGreaterThan(0);
    const { key, value } = JSON.parse(written[0]) as { key: string; value: string };
    expect(window.localStorage.getItem(key)).toBeNull();
    cleanup();
    const told = () => act(async () => { window.dispatchEvent(new StorageEvent('storage', { key, newValue: value })); });

    remember();
    await read('/comercial');
    await told();
    nothingOf('A');
    cleanup();

    for (const own of [{ baseUrl: 'http://other.example' }, { useGatewayCookie: false }]) {
      remember(own);
      await read('/comercial');
      await told();
      expect(found('SECRETO-A-F1')).not.toEqual([]);
      cleanup();
    }
  });
});

describe('the API explorer learns of the access', { timeout: 60_000 }, () => {
  const ask = async (op: string) => {
    await go(`/herramientas/api?op=${op}`);
    await press(/Ejecutar en API en Vivo/);
  };
  it.each([[401, 'op-invoices'], [401, 'op-config'], [403, 'op-invoices'], [403, 'op-invoice']])('%i to %s: what the console had read is no longer there, and the answer says why', async (status, op) => {
    await read('/comercial');
    refuses = everywhere(status);
    await ask(op);
    expect(text()).toContain(`refused ${status}`);
    nothingOf('A');
    await go('/comercial');
    nothingOf('A');
  });

  it.each([[403, 'op-config'], [500, 'op-invoices'], ['network', 'op-invoices']] as Array<[Refusal, string]>)('%s to %s withdraws nothing the console had read', async (refusal, op) => {
    await read('/comercial');
    refuses = everywhere(refusal);
    await ask(op);
    await go('/comercial');
    expect(found('SECRETO-A-F1')).not.toEqual([]);
  });

  it('an answer of 401 to the session before does not empty the one of now', async () => {
    companies = [A, B];
    await read('/herramientas/api?op=op-invoices');
    refuses = only(401, '/v1/invoices');
    holds = (path) => path === '/v1/invoices';
    await press(/Ejecutar en API en Vivo/);
    refuses = () => undefined;
    holds = () => false;
    await go('/ajustes');
    await press(/Cerrar sesión/);
    await sync();
    await letGo();
    await go('/comercial');
    expect(found('SECRETO-A-F1')).not.toEqual([]);
  });

  it('an id typed for one company does not stay in the form for another', async () => {
    companies = [A, B];
    await read('/herramientas/api?op=op-invoices');
    fireEvent.change(screen.getByLabelText(/customer_id/), { target: { value: 'SECRETO-A-cus' } });
    fireEvent.mouseDown(screen.getAllByRole('combobox', { hidden: true }).find((c) => c.textContent?.includes('SECRETO-A entidad'))!);
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: /SECRETO-B/ })); });
    expect((screen.getByLabelText(/customer_id/) as HTMLInputElement).value).toBe('');
  });
});

describe('the session is renewed', { timeout: 60_000 }, () => {
  const encode = (value: object) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const ANA = { sub: 'ana', name: 'Ana Ñ. Sintética', tenant_id: 'org-1', entities: [A, B], permissions: ['invoices:read'], iat: 1, exp: 2, jti: 'a' };
  const token = (claims: object) => `${encode({ alg: 'HS256' })}.${encode(claims)}.firma${JSON.stringify(claims).length}`;
  const RENEWED = token({ ...ANA, exp: 4, iat: 3, jti: 'bcd' });

  let app: ReturnType<typeof useApp>;
  const Probe = () => { app = useApp(); return null; };
  const start = async () => {
    remember({ useGatewayCookie: false });
    render(<MemoryRouter><AppProvider><Probe /><CommercialPage /></AppProvider></MemoryRouter>);
    act(() => app.updateApiConfig({ token: token(ANA) }));
    await act(async () => app.syncFromLiveApi());
    fireEvent.click(screen.getByRole('button', { name: /CFDI\/PDF/ }));
    expect(screen.getByRole('dialog').textContent).toContain('SECRETO-A-F1');
  };

  /** What was read, and its reading: a new one starts the pages over. */
  const kept = () => ({ invoices: app.invoices.length, companies: app.entities.length, webhooks: app.webhooks.length, blockers: app.closeStatus.blockers.length, reading: app.reading, company: app.apiConfig.entityId });

  it('for the same person: the document stays open, with its company, before and after the next sync', async () => {
    await start();
    const before = kept();
    expect(before).toMatchObject({ invoices: 1, companies: 1, webhooks: 1, blockers: 1, company: A });
    act(() => app.updateApiConfig({ token: RENEWED }));
    expect(kept()).toEqual(before);
    await act(async () => app.syncFromLiveApi());
    expect(kept()).toEqual(before);
    expect(screen.getByRole('dialog').textContent).toContain('SECRETO-A-F1');
  });

  it('for the same person, with a read of the old token that ends in 401: nothing is lost', async () => {
    await start();
    const before = kept();
    refuses = (_path, authorization) => (authorization.includes(RENEWED) ? undefined : 401);
    holds = () => true;
    let late!: Promise<void>;
    await act(async () => { late = app.syncFromLiveApi(); });
    act(() => app.updateApiConfig({ token: RENEWED }));
    await letGo();
    await act(async () => late);
    expect(app.liveSyncing).toBe(false);
    expect(kept()).toEqual(before);
    expect(screen.getByRole('dialog').textContent).toContain('SECRETO-A-F1');
  });

  it.each([
    ['another person', token({ ...ANA, sub: 'eva' })],
    ['another organisation', token({ ...ANA, tenant_id: 'org-2' })],
    ['fewer companies', token({ ...ANA, entities: [B] })],
    ['fewer permissions', token({ ...ANA, permissions: [] })],
    ['another provider', token({ ...ANA, iss: 'https://other.example' })],
    ['a token that names nobody', token({ iat: 3 })],
    ['no token', ''],
  ])('for %s: nothing is inherited, not even the company, and a late answer brings nothing back', async (_name, next) => {
    await start();
    holds = () => true;
    let late!: Promise<void>;
    await act(async () => { late = app.syncFromLiveApi(); });
    act(() => app.updateApiConfig({ token: next }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await letGo();
    await act(async () => late);
    nothingOf('A');
    expect(JSON.stringify([app.entities, app.invoices, app.customers, app.webhooks, app.closeStatus])).not.toContain('SECRETO');
    expect(app.apiConfig.entityId).toBe('');
    expect(window.localStorage.getItem(API_CONFIG_STORAGE_KEY)).not.toContain(A);
  });

  it('a token typed after the page loads keeps the company this browser remembered', async () => {
    remember({ useGatewayCookie: false, entityId: B });
    render(<MemoryRouter><AppProvider><Probe /></AppProvider></MemoryRouter>);
    act(() => app.updateApiConfig({ token: token(ANA) }));
    expect(app.apiConfig.entityId).toBe(B);
  });

  it('a token is of the same person only with every claim but those of its issue', () => {
    expect(personOf(RENEWED)).toBe(personOf(token(ANA)));
    for (const other of ['', 'x', 'a.b.c', token({ iat: 1 }), token({ iat: 2 })]) expect(personOf(other)).toBe(other);
  });
});

describe('another company on screen', { timeout: 60_000 }, () => {
  it('a notice that names a document of the first one goes with it', async () => {
    companies = [A, B];
    URL.createObjectURL = () => 'blob:x';
    URL.revokeObjectURL = () => undefined;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await read('/comercial');
    await press(/CFDI\/PDF/);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Exportar CFDI a PDF/ }));
    expect(text()).toMatch(/exportado a PDF vectorial: CFDI_SECRETO-A-F1/);
    await go('/ajustes');
    fireEvent.mouseDown(screen.getByLabelText(/Entidad activa/));
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: new RegExp(B) })); });
    await waitFor(() => expect(text()).not.toMatch(/SECRETO-A-F1/));
  });

  it('and no page shows a row of the first one once the second is read', async () => {
    companies = [A, B];
    await read('/');
    await go('/ajustes');
    fireEvent.mouseDown(screen.getByLabelText(/Entidad activa/));
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: new RegExp(B) })); });
    await sync();
    // The selectors list both companies, and the webhooks are of the firm; no other datum of the first one is anywhere.
    for (const path of ['/comercial', '/fiscal', '/contabilidad', '/nomina', '/asistencia-ia', '/perfil/configurador', '/perfil/ejecutivo', '/perfil/consejo', '/perfil/autorizador']) {
      await go(path);
      for (const each of screen.queryAllByRole('tab')) { fireEvent.click(each); expect(found(/SECRETO-A(?! entidad)/)).toEqual([]); }
      expect(found(/SECRETO-A(?! entidad)/)).toEqual([]);
    }
  });
});
