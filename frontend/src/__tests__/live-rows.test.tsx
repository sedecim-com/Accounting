import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '@/App';
import { formatMoney } from '@/components/SoftLabel';
import { API_CONFIG_STORAGE_KEY, READ_ONLY_CONSOLE } from '@/services/mnemosine-api';
import { closeStatusFromApi, preRegistrationFromApi } from '@/services/live-rows';
import { fromCfdiPreReg, fromCustomerInvoice, fromVendorBill, generateCfdiPdfBytes } from '@/utils/cfdi-pdf';
import type { CfdiPreRegistration, CustomerInvoice, VendorBill } from '@/types/mnemosine';

// MNE-001-1440: the console as it is served, over the rows as the API answers them: the names of its
// columns, amounts as text, days as instants. Every page reads them, and what they do not say is said to be missing.
const ENTITY = '11111111-1111-4111-8111-111111111111';
const PERIOD = '33333333-3333-4333-8333-333333333333';
const UUIDS = { received: 'AAAAAAAA-1111-4111-8111-111111111111', invoice: 'BBBBBBBB-2222-4222-8222-222222222222', bill: 'CCCCCCCC-3333-4333-8333-333333333333' };
const amounts = { subtotal: '1000.0000', tax_amount: '160.0000', total_amount: '1160.0000', currency_code: 'USD' };

const received = {
  id: 'pre-1', cfdi_uuid: UUIDS.received, emisor_rfc: 'PRV190101AA1', emisor_nombre: 'Proveedor Uno', cfdi_fecha: '2026-12-16T02:00:00.000Z',
  document_date: '2026-12-15T00:00:00.000Z', document_type: 'bill', external_reference: 'B77', ...amounts, account_mapping_confidence: '0.80',
  status: 'ready', approval_status: 'pending', default_account_id: 'acc-1',
  lines: [{ clave_prod_serv: '81111500', clave_unidad: 'E48', descripcion: 'Soporte de diciembre', cantidad: '2.000000', valor_unitario: '500.000000', importe: '1000.0000' }],
};
const invoice = {
  id: 'inv-1', invoice_number: 'FAC-9', customer_id: 'cus-1', customer_name: 'Cliente Uno', ...amounts, amount_due: '1160.0000',
  invoice_date: '2026-12-15T00:00:00.000Z', due_date: '2027-01-14T00:00:00.000Z', cfdi_uuid: UUIDS.invoice, cfdi_status: null, status: 'sent',
};
const bill = {
  id: 'bill-1', bill_number: 'CXP-4', vendor_id: 'ven-1', vendor_name: 'Proveedor Dos', ...amounts, amount_due: '0.0000',
  bill_date: '2026-12-15T00:00:00.000Z', due_date: '2027-01-14T00:00:00.000Z', cfdi_uuid: UUIDS.bill, status: 'posted',
};
const entry = {
  id: 'je-1', entry_number: 'JE-1', entry_date: '2026-12-15T00:00:00.000Z', description: 'Provisión', status: 'posted', source_type: 'manual',
  total_debits: '1160.0000', total_credits: '1160.0000',
};
const party = (id: string, tax_id: string | null, tax_id_type: string | null = 'rfc') => ({
  id, company_name: `Parte ${id}`, tax_id, tax_id_type, currency_code: 'USD', payment_terms: 'NET_30', is_active: true,
});
type Rows = Record<string, unknown>;
const FULL: Rows = {
  '/v1/accounts': [{ id: 'acc-1', code: '6015', name: 'Servicios', account_type: 'expense' }],
  '/v1/xml/pre-registrations': [received], '/v1/invoices': [invoice], '/v1/bills': [bill], '/v1/journal-entries': [entry],
  '/v1/customers': [party('cus-1', 'CLI190202BB2')], '/v1/vendors': [party('ven-1', 'PRD180303CC3')],
  '/v1/xml/processing-rules': [{ id: 'rule-1', rule_name: 'Regla de soporte', conditions: { field: 'emisor_rfc', operator: 'equals', value: 'PRV190101AA1' }, actions: { set_account: 'acc-1' }, is_active: true }],
  '/v1/payroll/employees': [{ id: 'emp-1', employee_number: 'E-1', first_name: 'Persona', last_name: 'Uno', hire_date: '2025-01-06T00:00:00.000Z', status: 'active', country_code: 'MX', salary_type: 'salary', annual_salary: '120000.00', currency_code: 'MXN', work_state: 'QUE' }],
  '/v1/payroll/pay-periods': [{ id: 'pp-1', period_start: '2026-12-16T00:00:00.000Z', period_end: '2026-12-31T00:00:00.000Z', pay_date: '2026-12-31T00:00:00.000Z' }],
  '/v1/ai/drafts': [{
    id: 'draft-1', status: 'pending_review', ai_confidence: '0.90', ai_reasoning: 'Por su concepto', created_at: '2026-12-15T10:00:00.000Z', origin: null,
    payload: { entry_date: '2026-12-15', description: 'Borrador de soporte', reference: 'B77', lines: [{ account_code: '6015', debit: 1000, description: 'Soporte' }, { account_code: '2010', credit: 1000 }] },
  }],
  '/v1/ai/questions': [{ id: 'q-1', status: 'pending', question: '¿Es gasto?', context: 'CFDI B77', options: null, answer: null, is_precedent: false, created_at: '2026-12-15T10:00:00.000Z' }],
  '/v1/webhooks': [{ id: 'wh-1', url: 'https://hooks.example.test/m', events: ['invoice.paid'], is_active: true, created_at: '2026-12-15T10:00:00.000Z' }],
};
const CLOSE = {
  can_close: false, blocking_issues: ['Conciliación pendiente'], warnings: ['Falta un registro'],
  checklist: [{ codigo: 'bank-reconciled', item: 'Bank reconciliations complete', is_complete: false, severity: 'warning' }],
};

/** What the charts ask of a browser and jsdom does not have. */
class NoResize { observe() {} unobserve() {} disconnect() {} }

const text = () => document.body.textContent ?? '';
const UNREAD = /undefined|NaN|null|Invalid Date|T00:00:00/;

/** The lists the API serves by pages, saying how many there are. */
const PAGED = ['accounts', 'journal-entries', 'customers', 'vendors', 'invoices', 'bills', 'xml/pre-registrations'].map((list) => `/v1/${list}`);
/** The lists that fail, and those of which there are more than the page brings. */
type Answers = { fails?: string[]; total?: Record<string, number> };

/** The console, live, with those rows on that page. The portfolio of the API names no RFC, regime nor currency. */
const open = async (path: string, rows: Rows = FULL, { fails = [], total = {} }: Answers = {}) => {
  vi.stubGlobal('ResizeObserver', NoResize);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const asked = new URL(url, 'http://localhost').pathname;
    const data = asked === '/v1/portfolio'
      ? [{ entity_id: ENTITY, name: 'Entidad Uno', is_active: true, current_period: { id: PERIOD, name: 'Periodo 12/2026', status: 'open' }, ended_open_periods: 0, pending_drafts: 0, pending_questions: 0 }]
      : asked.endsWith('/close-status') ? CLOSE : (rows[asked] ?? []);
    if (fails.some((list) => asked.endsWith(list))) return new Response('{}', { status: 500 });
    const pagination = PAGED.includes(asked) ? { page: 1, per_page: 100, total_count: total[asked] ?? (data as unknown[]).length } : undefined;
    return new Response(JSON.stringify({ data, pagination }), { status: 200 });
  }));
  window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: ENTITY, language: 'es-MX', useGatewayCookie: true }));
  window.history.pushState({}, '', path);
  render(<App />);
  await waitFor(() => expect(text()).toContain('Avance de sólo consulta'));
  await act(async () => { fireEvent.click(screen.getByLabelText(/Sincronizar datos desde Mnemosine/i)); });
  expect(text()).toContain('Entidad Uno');
};
const read = (blob: Blob) => new Promise<string>((done) => {
  const reader = new FileReader();
  reader.onload = () => done(String(reader.result));
  reader.readAsText(blob, 'latin1');
});
/** The text of a PDF, read from its bytes as any reader does: each string it draws, unescaped, in the encoding its fonts declare. */
const textOf = (pdf: string): string => {
  const encoding = pdf.match(/\/BaseFont [^>]*\/Encoding \/WinAnsiEncoding/g)?.length === 3 ? 'windows-1252' : 'us-ascii';
  const drawn = Array.from(pdf.matchAll(/\(((?:\\.|[^\\()])*)\) Tj/g), ([, string]) =>
    string.replace(/\\([0-7]{3}|.)/g, (_all, code: string) => (code.length === 3 ? new TextDecoder(encoding).decode(Uint8Array.of(parseInt(code, 8))) : code)));
  return drawn.join('\n');
};
/** What the PDF of that button says, and the name of its file. */
const pdfOf = async (button: HTMLElement) => {
  const blobs: Blob[] = [];
  const names: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) { names.push(this.download); });
  URL.createObjectURL = (b) => (blobs.push(b as Blob), 'blob:x');
  URL.revokeObjectURL = () => undefined;
  fireEvent.click(button);
  vi.restoreAllMocks();
  return { said: textOf(await read(blobs[0])), name: names[0] };
};
/** Opens the document of a row, reads the view, downloads its PDF from there and closes it. */
const documentOf = async (button: HTMLElement) => {
  fireEvent.click(button);
  const dialog = screen.getByRole('dialog');
  const view = dialog.textContent ?? '';
  const pdf = await pdfOf(within(dialog).getByRole('button', { name: /PDF/i }));
  fireEvent.click(screen.getByLabelText(/Cerrar visualizador CFDI/i));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  for (const said of [view, pdf.said, pdf.name]) expect(said).not.toMatch(UNREAD);
  return { view, pdf: pdf.said, name: pdf.name };
};
const tab = (name: RegExp) => fireEvent.click(screen.getByRole('tab', { name }));

const PAGES = {
  'a received CFDI, in Fiscal': { path: '/fiscal', button: async () => screen.getByRole('button', { name: /Ver CFDI/i }), uuid: UUIDS.received, rfc: 'PRV190101AA1' },
  'an invoice, in Commercial': { path: '/comercial', button: async () => screen.getByRole('button', { name: /CFDI\/PDF/i }), uuid: UUIDS.invoice, rfc: 'CLI190202BB2' },
  'a bill, in Commercial': {
    path: '/comercial', button: async () => { tab(/Facturas proveedores/i); return screen.getByRole('button', { name: /CFDI\/PDF/i }); }, uuid: UUIDS.bill, rfc: 'PRD180303CC3',
  },
  'a received CFDI, in Audit': {
    path: '/perfil/ejecutivo', button: async () => { tab(/CFDI y facturas/i); return screen.getAllByRole('button', { name: /^Ver$/i })[0]; }, uuid: UUIDS.received, rfc: 'PRV190101AA1',
  },
  'an invoice, in Audit': {
    path: '/perfil/ejecutivo', button: async () => { tab(/CFDI y facturas/i); return screen.getAllByRole('button', { name: /^Ver$/i })[1]; }, uuid: UUIDS.invoice, rfc: 'CLI190202BB2',
  },
} as const;
type Page = keyof typeof PAGES;

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the rows of the API, on the pages', { timeout: 60_000 }, () => {
  it.each(Object.keys(PAGES) as Page[])('%s: the view and the PDF carry its UUID, day, amounts, currency and RFC', async (page) => {
    const { path, button, uuid, rfc } = PAGES[page];
    await open(path);
    const { view, pdf, name } = await documentOf(await button());
    expect(text()).not.toMatch(UNREAD);
    for (const said of [view, pdf]) for (const given of [uuid, rfc, '2026-12-15', 'USD', '1,000.00', '160.00', '1,160.00']) expect(said).toContain(given);
    expect(name).toContain(uuid.slice(0, 8));
  });

  it('and no more than that: neither method, regime, use, place, concept nor series is made up', async () => {
    await open('/comercial');
    const { view, pdf, name } = await documentOf(screen.getByRole('button', { name: /CFDI\/PDF/i }));
    for (const said of [view, pdf]) {
      expect(said).not.toMatch(/PUE|PPD|601 - |G03|06600|Transferencia|Servicios facturados|84111500|16%/);
      expect(said).toContain('Conceptos: No informado');
    }
    expect(name).toBe('CFDI_FAC-9_BBBBBBBB.pdf');
  });

  it('a received CFDI keeps its own concepts and its suggested account', async () => {
    await open('/fiscal');
    expect(text()).toContain('6015 · Servicios');
    expect(text()).toContain('Confianza 80%');
    const { view, pdf } = await documentOf(screen.getByRole('button', { name: /Ver CFDI/i }));
    for (const said of [view, pdf]) for (const given of ['Soporte de diciembre', '81111500', 'B77', '500.00']) expect(said).toContain(given);
  });

  const bare: Rows = {
    '/v1/xml/pre-registrations': [{ id: 'pre-2', document_type: 'bill', status: 'draft', lines: null }],
    '/v1/invoices': [{ id: 'inv-2', customer_id: 'cus-2', customer_name: 'Cliente Uno', status: 'draft' }],
    '/v1/bills': [{ id: 'bill-2', vendor_id: 'gone', status: 'draft' }],
    '/v1/customers': [party('cus-2', '98-7654321', 'ein')],
  };
  it.each(Object.keys(PAGES) as Page[])('%s: a row that says none of it is opened and printed, saying what is missing', async (page) => {
    const { path, button } = PAGES[page];
    await open(path, bare);
    const { view, pdf, name } = await documentOf(await button());
    expect(text()).not.toMatch(UNREAD);
    for (const said of [view, pdf]) {
      expect(said).toContain('No informado');
      expect(said).not.toMatch(/MXN|\$0\.00|98-7654321|XAXX010101000/);
      expect(said).not.toMatch(/FAC|CXP|PENDIENTE-TIMBRE|SIN-UUID/);
      // Nor is it said to be unstamped: the row does not say that either.
      expect(said).not.toMatch(/NO TIMBRADO|Timbrado: PENDIENTE/);
      expect(said).toMatch(/UUID\)?: ?\n?No informado/);
      expect(said).toMatch(/Serie ?\/ ?Folio: No informado/);
    }
    expect(name).toBe('CFDI.pdf');
  });

  it.each(['/', '/comercial', '/fiscal', '/contabilidad', '/informes', '/bancos', '/activos', '/nomina', '/administracion', '/asistencia-ia', '/perfil/capturista', '/perfil/configurador', '/perfil/ingesta-ocr', '/perfil/ejecutivo', '/perfil/consejo', '/perfil/autorizador'])('%s opens with them', async (path) => {
    await open(path);
    for (let i = 0; i < screen.queryAllByRole('tab').length; i++) {
      fireEvent.click(screen.getAllByRole('tab')[i]);
      expect(text()).not.toMatch(/undefined|NaN|Invalid Date|T00:00:00/);
    }
  });
});

describe('what the console does not read', { timeout: 60_000 }, () => {
  const tabs = async (path: string, rows: Rows = FULL) => {
    await open(path, rows);
    const seen = [text()];
    for (let i = 0; i < screen.queryAllByRole('tab').length; i++) { fireEvent.click(screen.getAllByRole('tab')[i]); seen.push(text()); }
    return seen.join('\n');
  };

  it.each([
    ['/fiscal', ['Regla de soporte', 'emisor_rfc equals PRV190101AA1', '6015 · Servicios']], ['/nomina', ['Persona Uno', '120,000.00']], ['/administracion', ['https://hooks.example.test/m', 'invoice.paid']],
    ['/asistencia-ia', ['Borrador de soporte', '1,000.00', 'Confianza 90%', '¿Es gasto?', 'CFDI B77']], ['/contabilidad', ['JE-1', 'Conciliación pendiente']],
  ])('%s: the other lists are read too', async (path, given) => {
    const seen = await tabs(path);
    for (const said of given) expect(seen).toContain(said);
  });

  it.each(['/', '/informes', '/perfil/consejo'])('%s: neither the balances nor the months of the demo stand for those of the entity', async (path) => {
    const seen = await tabs(path);
    expect(seen).toContain('mnemosine report trial-balance show');
    expect(seen).not.toMatch(/398,450|292,450|Balanza cuadrada|Ecuación contable cuadrada|ties: true/);
    expect(document.querySelector('.recharts-area, .recharts-bar')).toBeNull();
  });

  it('the figures that depend on them are not shown as zero, nor is an unknown close as ready', async () => {
    expect(await tabs('/perfil/consejo', {})).toMatch(/Ingresos acumulados—/);
    cleanup();
    expect(await tabs('/perfil/ejecutivo')).toMatch(/Ecuación contableNo informado/);
  });
});

it('the notice that a click raises stays, though another one was open', async () => {
  await open('/activos');
  const after = (ms: number) => act(async () => { await new Promise((later) => { setTimeout(later, ms); }); });
  for (let i = 0; i < 2; i++) {
    fireEvent.click(screen.getByRole('button', { name: /Ejecutar depreciación mensual/i }));
    // Longer than the notice takes to leave the screen.
    await after(700);
    expect(text()).toContain(READ_ONLY_CONSOLE);
  }
}, 60_000);

describe('the RFC of the issuer', () => {
  const given = { ...preRegistrationFromApi(received) };
  it.each([['absent', undefined, ''], ['null', null, ''], ['empty', '', ''], ['given', ' PRV190101AA1 ', 'PRV190101AA1']])(
    '%s: the model and the PDF say so', async (_case, rfc, shown) => {
      for (const mode of ['live', 'demo'] as const) {
        const model = fromCfdiPreReg({ ...given, emisor_rfc: rfc } as unknown as CfdiPreRegistration, 'Entidad Uno', 'EUN200101AB1', { mode });
        expect(model.emisorRfc).toBe(shown);
        const bytes = new TextDecoder('latin1').decode(generateCfdiPdfBytes(model));
        expect(bytes).not.toMatch(/undefined|null/);
        if (shown) expect(bytes).toContain(shown);
        for (const said of [model.cadenaOriginal, model.xmlRaw, model.satVerifyUrl]) expect(said).not.toMatch(/undefined|null/);
      }
    });
});

describe('one row', () => {
  it('takes the day of the document, and that of the CFDI only without it', () => {
    expect(preRegistrationFromApi(received).fecha).toBe('2026-12-15');
    expect(preRegistrationFromApi({ ...received, document_date: null }).fecha).toBe('2026-12-16');
  });

  it('gives the kind of CFDI of its document, and none when it is of another kind', () => {
    const kinds = ['bill', 'expense', 'invoice', 'credit_note', 'payment', 'journal_entry'];
    expect(kinds.map((document_type) => preRegistrationFromApi({ document_type }).tipo_comprobante)).toEqual(['I', 'I', 'I', 'E', 'P', '']);
  });

  it('what keeps the period open is what the API answered', () => {
    const status = closeStatusFromApi(CLOSE, { id: PERIOD, name: 'Periodo 12/2026', status: 'open' });
    expect(status.blockers.map((b) => b.label)).toEqual(['Conciliación pendiente']);
    expect(status.warnings.map((w) => w.label)).toEqual(['Falta un registro']);
    expect(status.checks[0]).toMatchObject({ code: 'bank-reconciled', status: 'warning' });
    expect(status.can_close).toBe(false);
  });

  it('an amount nobody stated is a dash, and one without its currency carries none', () => {
    expect(formatMoney(NaN)).toBe('—');
    expect(formatMoney(12.5, '')).toBe('12.50');
  });
});

// What a party is on file with, and whether it is an RFC. All of them are made up.
const EIN = '98-7654321';
describe('the tax id of a party', { timeout: 60_000 }, () => {
  const SIDES = {
    customer: { rows: (id: string, kind: string | null) => ({ '/v1/invoices': [invoice], '/v1/customers': [party('cus-1', id, kind)] }), tab: /Facturas de clientes|Facturas clientes/i },
    vendor: { rows: (id: string, kind: string | null) => ({ '/v1/bills': [bill], '/v1/vendors': [party('ven-1', id, kind)] }), tab: /Facturas proveedores/i },
  };
  it.each((['customer', 'vendor'] as const).flatMap((side) => [
    [side, 'an RFC by its kind', 'CLI190202BB2', 'rfc', true], [side, 'an RFC by its shape, with no kind', 'CLI190202BB2', null, true],
    [side, 'an EIN with no kind', EIN, null, false], [side, 'an EIN by its kind', EIN, 'ein', false],
    [side, 'the shape of an RFC on a day that does not exist', 'CLI190230BB2', null, false], [side, 'the shape of an RFC, of another kind', 'CLI190202BB2', 'vat', false],
  ] as const))('%s, %s: only an RFC is called one', async (side, _case, id, kind, isAnRfc) => {
    await open('/comercial', SIDES[side].rows(id, kind));
    if (side === 'vendor') tab(SIDES.vendor.tab);
    expect(text().includes(id)).toBe(isAnRfc);
    const { view, pdf } = await documentOf(screen.getByRole('button', { name: /CFDI\/PDF/i }));
    for (const said of [view, pdf]) {
      expect(said.includes(id)).toBe(isAnRfc);
      expect(new RegExp(`RFC( Emisor)?: ${id}`).test(said)).toBe(isAnRfc);
    }
    // The directory shows the id all the same, by its own name.
    tab(/Directorio/i);
    expect(text()).toContain(`: ${id}`);
    expect(text().includes(`RFC: ${id}`)).toBe(isAnRfc);
  });

  it('two RFCs that differ in Ñ are two in the PDF, and & is kept, for the issuer and the receiver', () => {
    const drawn = (issuer: string, receiver: string) => {
      const model = fromCustomerInvoice({ id: 'i', invoice_number: 'F-1', customer_name: 'Señal & Compañía (Güera) — «Ω»', customer_rfc: receiver, issue_date: '2026-12-01', due_date: '2026-12-31', subtotal: 1, tax: 0, total: 1, balance_due: 1, currency: 'MXN', status: 'posted', cfdi_status: 'none' } as CustomerInvoice, 'Peña y Año', issuer, { mode: 'live' });
      return textOf(new TextDecoder('latin1').decode(generateCfdiPdfBytes(model)));
    };
    const RFCS = ['ÑAÑ200101AB1', 'NAN200101AB1', 'A&Ñ200101AB1'];
    for (const issuer of RFCS) for (const receiver of RFCS) {
      const said = drawn(issuer, receiver).split('\n');
      expect(said.filter((line) => line.startsWith('RFC: '))).toEqual([`RFC: ${issuer}`, `RFC: ${receiver}`]);
    }
    expect(drawn('ÑAÑ200101AB1', 'A&Ñ200101AB1')).toContain('Señal & Compañía (Güera) — «?»');
  });
});

describe('what is owed, and since when', { timeout: 60_000 }, () => {
  const owed = (id: string, over: Rows) => ({ ...invoice, id, invoice_number: id, total_amount: '100.0000', amount_due: '100.0000', currency_code: 'MXN', ...over });
  const many = Array.from({ length: 100 }, (_, i) => owed(`F${i}`, {}));
  const CASES: Array<[string, unknown[], Answers]> = [
    ['a draft', [owed('F1', { status: 'draft' })], {}],
    ['two currencies', [owed('F1', {}), owed('F2', { currency_code: 'USD' })], {}],
    ['101 of them, in pages of 100', many, { total: { '/v1/invoices': 101, '/v1/bills': 101 } }],
    ['one due after the day the demo is aged at', [owed('F1', { due_date: '2026-12-28T00:00:00.000Z' })], {}],
    ['none', [], {}],
    ['a read that failed', [], { fails: ['/v1/invoices', '/v1/bills'] }],
  ];
  it.each(CASES)('%s: no total is given, and the report that has it is named', async (_case, invoices, answers) => {
    const rows = { '/v1/invoices': invoices, '/v1/bills': invoices.map((i) => ({ ...(i as Rows), bill_number: (i as Rows).invoice_number, bill_date: '2026-12-15T00:00:00.000Z' })) };
    await open('/perfil/consejo', rows, answers);
    expect(text()).toContain('CxC abiertas: —');
    cleanup();
    await open('/informes', rows, answers);
    for (const name of screen.getAllByRole('tab').map((t) => t.textContent)) {
      tab(new RegExp(`^${name!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
      expect(text()).not.toMatch(/Vigente|1-30 d|\$[\d,]*00\.00/);
    }
    for (const said of ['mnemosine report aged-receivable show', 'mnemosine report aged-payable show']) expect(text()).toContain(said);
  });
});

describe('how many there are', { timeout: 60_000 }, () => {
  const PAGES_COUNTING: Array<[string, RegExp, string, string]> = [
    ['/comercial', /^Facturas (de )?clientes/i, '/v1/invoices', 'facturas de clientes'],
    ['/comercial', /^Facturas (de )?proveedores/i, '/v1/bills', 'facturas de proveedores'],
    ['/contabilidad', /^Pólizas y mayor/, '/v1/journal-entries', 'pólizas'],
    ['/contabilidad', /^Catálogo de cuentas/, '/v1/accounts', 'catálogo de cuentas'],
    ['/fiscal', /\(/, '/v1/xml/pre-registrations', 'CFDI recibidos'],
  ];
  const label = (name: RegExp) => screen.getAllByRole('tab', { name })[0].textContent;
  it.each(PAGES_COUNTING)('%s %s: said only of a list read whole, and a failed read is not a zero', async (path, name, list, called) => {
    await open(path);
    expect(label(name)).toContain('(1)');
    expect(text()).not.toMatch(/No se pudo leer|Lectura incompleta/);
    cleanup();
    await open(path, { ...FULL, [list]: [] });
    expect(label(name)).toContain('(0)');
    cleanup();
    await open(path, FULL, { total: { [list]: 101 } });
    expect(label(name)).toContain('(—)');
    expect(text()).toContain(`Lectura incompleta: ${called}.`);
    cleanup();
    await open(path, { ...FULL, [list]: [] }, { fails: [list] });
    expect(label(name)).toContain('(—)');
    expect(text()).toContain(`No se pudo leer: ${called}.`);
  });

  it('a close that was not read is neither open nor free of blocks', async () => {
    await open('/contabilidad', FULL, { fails: ['/close-status'] });
    tab(/Diagnóstico de cierre/);
    expect(text()).toContain('No se leyó el diagnóstico de cierre');
    expect(text()).not.toMatch(/Ningún bloqueo pendiente|\(0 bloqueos\)/);
  });

  it('what the console never asks for is not counted as zero', async () => {
    for (const [path, name] of [['/activos', /Activo/i], ['/nomina', /Corridas|Nómina/i], ['/fiscal', /Lotes/i]] as const) {
      await open(path);
      expect(label(name)).toContain('(—)');
      cleanup();
    }
    await open('/perfil/ejecutivo');
    tab(/^Decisiones|^Bitácora/i);
    expect(text()).not.toContain('Integridad criptográfica verificada');
  });
});

describe('the figure and the words of a document', () => {
  const said = (total: number, moneda: string) => {
    const model = fromCfdiPreReg({ ...preRegistrationFromApi(received), total, moneda }, 'Entidad Uno', 'EUN200101AB1', { mode: 'live' });
    return { view: formatMoney(total, moneda), words: model.totalEnLetra, pdf: textOf(new TextDecoder('latin1').decode(generateCfdiPdfBytes(model))) };
  };
  it.each([
    [1.005, 'USD', '1.01', 'UN DÓLAR 01/100 USD'], [0.25, 'USD', '0.25', 'CERO DÓLARES 25/100 USD'], [2, 'USD', '2.00', 'DOS DÓLARES 00/100 USD'],
    [0.995, 'MXN', '1.00', 'UN PESO 00/100 M.N.'], [1.015, 'MXN', '1.02', 'UN PESO 02/100 M.N.'], [0, 'MXN', '0.00', 'CERO PESOS 00/100 M.N.'],
    [1160, 'EUR', '1,160.00', 'MIL CIENTO SESENTA EUR 00/100'], [2_001_021.5, 'MXN', '2,001,021.50', 'DOS MILLONES MIL VEINTIUN PESOS 50/100 M.N.'],
    [1_500_000_000, 'MXN', '1,500,000,000.00', 'MIL QUINIENTOS MILLONES PESOS 00/100 M.N.'], [-1.005, 'USD', '-1.01', 'MENOS UN DÓLAR 01/100 USD'],
  ])('%s %s: %s, %s', (total, currency, figure, words) => {
    const { view, words: written, pdf } = said(total, currency);
    expect(view.replace(/[^\d.,-]/g, '')).toBe(figure);
    expect(written).toBe(words);
    expect(pdf).toContain(words);
    expect(pdf).toContain(`$${figure} ${currency}`);
  });
});

describe('the number of a document', () => {
  const common = { issue_date: '2026-12-01', due_date: '2026-12-31', subtotal: 1, tax: 0, total: 1, balance_due: 1, currency: 'MXN', status: 'posted' };
  const drawn = (number: string, mode: 'live' | 'demo') => [
    fromCustomerInvoice({ ...common, id: 'i', invoice_number: number, customer_name: 'C', cfdi_status: 'none' } as CustomerInvoice, 'E', '', { mode }),
    fromVendorBill({ ...common, id: 'b', bill_number: number, vendor_name: 'V' } as VendorBill, 'E', '', { mode }),
  ].map((model) => textOf(new TextDecoder('latin1').decode(generateCfdiPdfBytes(model))).match(/Serie\/Folio: (.*?) {3}/)?.[1]);
  it.each(['F1842', 'FAC-9', 'A-B-7'])('%s is written once, whole', (number) => {
    for (const mode of ['live', 'demo'] as const) expect(drawn(number, mode)).toEqual([number, number]);
  });

  it('an invoice whose status says it has no stamp is said to have none, without a UUID', () => {
    const model = fromCustomerInvoice({ ...common, id: 'i', invoice_number: 'F1', customer_name: 'C', cfdi_status: 'none' } as CustomerInvoice, 'E', '', { mode: 'live' });
    expect(model).toMatchObject({ uuid: '', serie: '', folio: 'F1', selloSat: 'SIN TIMBRE FISCAL (NO TIMBRADO)', fechaTimbrado: 'PENDIENTE' });
  });
});
