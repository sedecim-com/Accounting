import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '@/App';
import { AppProvider, useApp } from '@/context/AppContext';
import { CommercialPage } from '@/pages/CommercialPage';
import { API_CONFIG_STORAGE_KEY, personOf } from '@/services/mnemosine-api';
import { listsOfRoute } from '@/utils/list-reads';
import CATALOG from '../../public/kb/openapi-catalog.json';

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
    '/v1/admin/integrations': [{ provider: 'pac', name: `${s} integración`, category: 'x', status: 'ok', description: s, note: `${s} nota` }],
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
const operation = (id: string, path: string, parameters: unknown[] = [], permissions: string[] = []) => ({
  id, key: `GET ${path}`, method: 'GET', path, summary: id, tag: 'x', dominioCode: '04', risk: 'lectura', writes: '', agentAllowed: true, parameters, permissions, linkedFichas: [],
});
const BY_ID = [{ name: 'id', in: 'path', required: true }];
/** One row of each list that has a route of its own for it. */
const DETAILS = ['/v1/accounts', '/v1/journal-entries', '/v1/customers', '/v1/vendors', '/v1/invoices', '/v1/bills', '/v1/xml/pre-registrations', '/v1/payroll/employees', '/v1/admin/integrations'];
const OPERATIONS = [
  ...DETAILS.map((list) => operation(`detail ${list}`, `${list}/{id}`, BY_ID)),
  operation('op-documents', '/v1/xml/xml-documents', [], ['bills:read']),
  operation('op-aged', '/v1/reports/aged-receivables', [], ['reports:read']),
  operation('op-several', '/v1/other', [], ['invoices:read', 'reports:read']),
  operation('op-invoices', '/v1/invoices', [{ name: 'customer_id', in: 'query', required: false }]),
  operation('op-invoice', '/v1/invoices/{id}', [{ name: 'id', in: 'path', required: true }]),
  operation('op-config', '/v1/admin/config'),
  operation('firm /v1/portfolio', '/v1/portfolio', [], ['accounts:read', 'journal_entries:read']),
  operation('firm /v1/webhooks', '/v1/webhooks', [], ['settings:manage']),
  operation('firm /v1/admin/integrations', '/v1/admin/integrations', [], ['settings:manage']),
];
const COMMANDS = [{ path: 'entry show', description: 'x', aliases: [], dominioCode: '01', risk: 'lectura', arguments: [{ name: 'entry_id', required: true, description: '' }], options: [], linkedFichas: [] }];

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
/** Whether the reason of a refusal quotes the address that was asked. */
let quotes: boolean;
/** Whether each datum says which route it came from: «SECRETO-A asiento» is then «SECRETO-A asiento</v1/journal-entries>». */
let traced: boolean;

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
  quotes = false;
  traced = false;
  remember();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const path = new URL(url, 'http://localhost').pathname;
    const answer = (body: unknown, status = 200) => {
      const written = JSON.stringify(body);
      return new Response(traced ? written.replace(/"[^"]*SECRETO-[AB][^"]*(?=")/g, `$&<${path}>`) : written, { status });
    };
    if (path.startsWith('/kb/')) return answer(path.includes('openapi') ? OPERATIONS : path.includes('cli-catalog') ? COMMANDS : []);
    sent.push(init);
    const headers = new Headers(init.headers);
    const refusal = refuses(path, headers.get('authorization') ?? '');
    const theirs = companies;
    if (holds(path)) await new Promise<void>((free) => held.push(free));
    if (path === '/auth/logout') return answer({});
    if (refusal === 'network') throw new TypeError('Failed to fetch');
    if (refusal) return answer({ error: { message: `refused ${refusal}${quotes ? `: ${url}` : ''}` } }, refusal);
    if (path === '/v1/portfolio') return answer({ data: theirs.map(entity) });
    const id = headers.get('x-entity-id') || theirs[0];
    if (path.endsWith('/close-status')) return answer({ data: { can_close: false, blocking_issues: [`SECRETO-${id === A ? 'A' : 'B'} bloqueo`] } });
    if (traced && path === '/v1/fiscal-periods') return answer({ data: [{ id: PERIOD, period_name: `SECRETO-${id === A ? 'A' : 'B'} periodo`, status: 'open' }] });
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

describe('the API explorer keeps nothing of an earlier request', { timeout: 60_000 }, () => {
  const ID = 'SECRETO-A id/9';
  /** The page as a person or a tool may read it: what it draws, its attributes and what its fields hold. */
  const page = () => [html(), document.title, window.location.href, ...Array.from(document.querySelectorAll('input, textarea'), (field) => (field as HTMLInputElement).value)].join('\n');
  const quoted = () => page().match(/.{0,40}SECRETO-A(?: |%20|\+)id.{0,40}/g) ?? [];
  const runButton = () => screen.getByRole('button', { name: /Ejecutar en API en Vivo/ }) as HTMLButtonElement;
  const askFor = async (op: string, field: RegExp = /^id \(path\)/) => {
    await go(`/herramientas/api?op=${encodeURIComponent(op)}`);
    fireEvent.change(screen.getByLabelText(field), { target: { value: ID } });
    await press(/Ejecutar en API en Vivo/);
  };

  // What the console knew of the list when its detail was read.
  const BEFORE: Array<[string, (list: string) => Promise<void>]> = [
    ['no sync before', async () => undefined],
    ['a sync before that could not read the list', async (list) => { refuses = only(403, list); await sync(); refuses = () => undefined; }],
    ['a sync before that read the list', sync],
  ];
  // Every list with no sync before, and the invoices in the three situations.
  it.each(BEFORE.flatMap(([name, before], i) => (i === 0 ? DETAILS : ['/v1/invoices']).flatMap((list) => (['shown', 'on its way'] as const).map((when) => [name, list, when, before] as const))))(
    '%s, 403 only on %s: its detail, %s, is not left',
    async (_name, list, when, before) => {
      await open('/herramientas/api');
      await before(list);
      const detail = `${list}/${encodeURIComponent(ID)}`;
      if (when === 'on its way') holds = (path) => path === detail;
      await askFor(`detail ${list}`);
      expect(quoted()).not.toEqual([]);
      refuses = only(403, list);
      await sync();
      expect(text()).toMatch(/No se pudo leer: /);
      expect(quoted()).toEqual([]);
      await letGo();
      expect(quoted()).toEqual([]);
      expect(text()).not.toMatch(/HTTP 200/);
      expect(runButton().disabled).toBe(false);
    },
  );

  it.each([['500 on its list', only(500, '/v1/invoices')], ['no network', everywhere('network')], ['everything read, perhaps by somebody else', () => undefined]] as Array<[string, typeof refuses]>)(
    'no sync before, then one with %s: neither the answer nor its id is left',
    async (_name, refusal) => {
      await open('/herramientas/api');
      await askFor('detail /v1/invoices');
      expect(quoted()).not.toEqual([]);
      refuses = refusal;
      await sync();
      expect(quoted()).toEqual([]);
      expect(text()).not.toMatch(/HTTP 200/);
    },
  );

  it('nothing is asked with it while a sync reads, and what was typed and not sent stays', async () => {
    await open('/herramientas/api');
    await go('/herramientas/api?op=op-invoice');
    fireEvent.change(screen.getByLabelText(/^id \(path\)/), { target: { value: ID } });
    holds = () => true;
    await sync();
    expect(runButton().disabled).toBe(true);
    // The portfolio first, and then the rest.
    await act(async () => { const waiting = held; held = []; waiting.forEach((answer) => answer()); });
    expect(runButton().disabled).toBe(true);
    await letGo();
    await waitFor(() => expect(runButton().disabled).toBe(false));
    expect((screen.getByLabelText(/^id \(path\)/) as HTMLInputElement).value).toBe(ID);
  });

  it.each([401, 403].flatMap((status) => ['with', 'without'].flatMap((synced) => ['op-invoice', 'op-invoices'].flatMap((op) => [false, true].map((quoting) => [status, op, synced, quoting] as const)))))(
    '%i to %s, %s a sync before (the reason quotes the address: %s): the page says the status and the route, and no id',
    async (status, op, synced, quoting) => {
      await open('/herramientas/api');
      if (synced === 'with') await sync();
      quotes = quoting;
      refuses = (path) => (path.startsWith('/v1/invoices') ? status : undefined);
      await askFor(op, op === 'op-invoice' ? /^id \(path\)/ : /customer_id/);
      expect(quoted()).toEqual([]);
      expect(text()).toContain(`HTTP ${status}`);
      expect(text()).toMatch(op === 'op-invoice' ? /ms · http:\/\/localhost:3000\/v1\/invoices\/\{id\}/ : /ms · http:\/\/localhost:3000\/v1\/invoices(?!\?)/);
      if (!quoting) expect(text()).toContain(`refused ${status}`);
      const copied = vi.fn();
      vi.stubGlobal('navigator', Object.assign(Object.create(window.navigator), { clipboard: { writeText: copied } }));
      await press(/Copiar curl/);
      expect(copied.mock.calls[0][0]).toContain('curl');
      expect(decodeURIComponent(copied.mock.calls[0][0])).not.toContain(ID);
    },
  );

  it.each([200, 403])('an answer of %i that comes with another operation chosen is not shown as of it, and what is typed there stays', async (status) => {
    await open('/herramientas/api');
    holds = (path) => path.startsWith('/v1/invoices/');
    if (status === 403) refuses = (path) => (path.startsWith('/v1/invoices/') ? 403 : undefined);
    await askFor('op-invoice');
    await go('/herramientas/api?op=op-invoices');
    fireEvent.change(screen.getByLabelText(/customer_id/), { target: { value: 'cus-7' } });
    await letGo();
    expect(text()).not.toMatch(/HTTP \d/);
    expect(quoted()).toEqual([]);
    expect((screen.getByLabelText(/customer_id/) as HTMLInputElement).value).toBe('cus-7');
  });

  it.each([['op-documents', false], ['op-aged', true], ['op-several', true]])('403 to %s, by the permission it needs: what was read under it stays: %s', async (op, stays) => {
    await read('/comercial');
    refuses = everywhere(403);
    await go(`/herramientas/api?op=${op}`);
    await press(/Ejecutar en API en Vivo/);
    await go('/comercial');
    expect(found('SECRETO-A-F1').length > 0).toBe(stays);
  });

  it('each list goes with the permission the catalog of routes says', () => {
    const operations = CATALOG as Array<{ method: string; path: string; permissions?: string[] }>;
    const routes = operations.filter(({ method, path }) => method === 'GET' && ['/v1/portfolio', '/v1/fiscal-periods/{id}/close-status', ...LISTS].includes(path));
    expect(routes).toHaveLength(LISTS.length + 2);
    for (const { path, permissions = [] } of routes) {
      const [list] = listsOfRoute(path);
      for (const permission of permissions) expect([path, listsOfRoute('', [permission])]).toEqual([path, expect.arrayContaining([list])]);
    }
  });

  it('what a server said of its health is not shown beside the address of another', async () => {
    await open('/ajustes');
    await press(/\/healthz/);
    expect(text()).toMatch(/\/healthz · HTTP 200/);
    fireEvent.change(screen.getByDisplayValue('http://localhost:3000'), { target: { value: 'http://other.example' } });
    expect(text()).not.toMatch(/\/healthz · HTTP/);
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

describe('nothing that came from a list outlives its refusal, wherever it was copied', { timeout: 240_000 }, () => {
  const CLOSE = `/v1/fiscal-periods/${PERIOD}/close-status`;
  const SOURCES = ['/v1/portfolio', '/v1/fiscal-periods', CLOSE, ...LISTS];
  /** What only that list gives and is not text that a trace can be added to. */
  const IDS: Record<string, string> = { '/v1/portfolio': 'EAA200101AB1', '/v1/customers': 'CLI190202BB2', '/v1/vendors': 'PRD180303CC3', '/v1/xml/pre-registrations': 'PRV190101AA1', '/v1/payroll/pay-periods': '2026-12-16 → 2026-12-31' };
  const PAGES = ['/', '/comercial', '/fiscal', '/contabilidad', '/informes', '/bancos', '/activos', '/nomina', '/administracion', '/asistencia-ia', '/perfil/capturista', '/perfil/configurador', '/perfil/ingesta-ocr', '/perfil/ejecutivo', '/perfil/consejo', '/perfil/autorizador', '/ajustes', '/herramientas/api', '/herramientas/cli'];
  /** Every page, tab and form of a new row, with what its fields hold and the files it gives. */
  const everything = async (): Promise<string> => {
    const said: string[] = [];
    const files: Blob[] = [];
    URL.createObjectURL = (blob) => (files.push(blob as Blob), 'blob:x');
    URL.revokeObjectURL = () => undefined;
    const names = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) { said.push(this.download); });
    const look = () => said.push(html(), document.title, ...Array.from(document.querySelectorAll('input, textarea'), (field) => (field as HTMLInputElement).value));
    for (const path of PAGES) {
      await go(path);
      look();
      for (const each of screen.queryAllByRole('tab')) { fireEvent.click(each); look(); }
      // The forms that choose from a list.
      for (const form of screen.queryAllByRole('button', { name: /^(Nuev[ao]|Calcular|Agregar|Registrar) / })) { fireEvent.click(form); look(); }
      for (const file of screen.queryAllByRole('button', { hidden: true, name: /Descargar Board Pack|Exportar paquete/ })) fireEvent.click(file);
    }
    names.mockRestore();
    expect(files).toHaveLength(2);
    for (const file of files) said.push(await new Promise<string>((done) => { const reader = new FileReader(); reader.onload = () => done(String(reader.result)); reader.readAsText(file); }));
    said.push(JSON.stringify({ ...window.localStorage }));
    return said.join('\n').replaceAll('&lt;', '<').replaceAll('&gt;', '>');
  };
  /** The routes that what is said came from. */
  const sources = (said: string) => SOURCES.filter((path) => said.includes(`<${path}>`) || said.includes(IDS[path] ?? '\0'));

  it('the trace finds every list while it is read', async () => {
    traced = true;
    await read('/');
    // The name of the period is the one of the portfolio when both give it.
    expect(sources(await everything())).toEqual(SOURCES.filter((path) => path !== '/v1/fiscal-periods'));
  });

  it.each(SOURCES)('the next sync, 403 on %s', async (path) => {
    traced = true;
    await read('/');
    refuses = only(403, path);
    await sync();
    const left = sources(await everything());
    // Of the period, the list gives the name only when the portfolio does not.
    expect(left).toEqual(SOURCES.filter((source) => source !== path && (source !== '/v1/fiscal-periods' || path === '/v1/portfolio')));
  });

  it.each(['/v1/portfolio', '/v1/webhooks', '/v1/admin/integrations'])('the explorer, 403 on %s, asked for one company and answered with another on screen', async (path) => {
    traced = true;
    companies = [A, B];
    await read(`/herramientas/api?op=${encodeURIComponent(`firm ${path}`)}`);
    [refuses, holds] = [everywhere(403), () => true];
    await press(/Ejecutar en API en Vivo/);
    const refusal = held;
    [refuses, holds, held] = [() => undefined, () => false, []];
    await go('/ajustes');
    fireEvent.mouseDown(screen.getByLabelText(/Entidad activa/));
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: new RegExp(B) })); });
    await sync();
    await act(async () => { refusal.forEach((answer) => answer()); });
    const lost = path === '/v1/portfolio' ? [path] : ['/v1/webhooks', '/v1/admin/integrations'];
    expect(sources(await everything())).toEqual(SOURCES.filter((source) => !lost.includes(source) && (source !== '/v1/fiscal-periods' || path === '/v1/portfolio')));
  });

  it('what was typed in the builder of commands for one company does not stay for another, nor after the session', async () => {
    companies = [A, B];
    const field = () => screen.getByLabelText(/entry_id/) as HTMLInputElement;
    for (const change of ['company', 'session']) {
      remember();
      await read('/herramientas/cli');
      await waitFor(() => expect(field()).toBeTruthy());
      fireEvent.change(field(), { target: { value: 'SECRETO-A-JE' } });
      expect(text()).toContain('entry show SECRETO-A-JE');
      if (change === 'company') {
        fireEvent.mouseDown(screen.getAllByRole('combobox', { hidden: true }).find((c) => c.textContent?.includes('SECRETO-A entidad'))!);
        await act(async () => { fireEvent.click(screen.getByRole('option', { name: /SECRETO-B/ })); });
      } else {
        refuses = everywhere(401);
        await sync();
      }
      expect(field().value).toBe('');
      expect(found('SECRETO-A-JE')).toEqual([]);
      cleanup();
      refuses = () => undefined;
    }
  });
});
