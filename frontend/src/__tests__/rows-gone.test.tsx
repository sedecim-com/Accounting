import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '@/App';
import { API_CONFIG_STORAGE_KEY } from '@/services/mnemosine-api';

// MNE-001-1440: a dialog, a form or a choice that was filled with a row ends when that row is no longer in what was
// read, or says something else. Each is opened while its list is on its way, with the row of before on screen.
const ENTITY = '11111111-1111-4111-8111-111111111111';
type Row = Record<string, unknown>;
/** The row of each list, with the name it has now. */
const ROWS: Record<string, (name: string) => Row> = {
  '/v1/accounts': (name) => ({ id: 'acc-1', code: name.replace('PRIMERO', '1020-77'), name: `${name} banco`, account_type: 'asset', is_active: true }),
  '/v1/customers': (name) => ({ id: 'cus-1', company_name: `${name} cliente`, tax_id: 'CLI190202BB2', currency_code: 'MXN', is_active: true }),
  '/v1/vendors': (name) => ({ id: 'ven-1', company_name: `${name} proveedor`, tax_id: 'PRD180303CC3', currency_code: 'MXN', is_active: true }),
  '/v1/payroll/pay-periods': (name) => ({ id: 'pp-1', period_start: name === 'PRIMERO' ? '2026-12-16T00:00:00.000Z' : '2027-01-01T00:00:00.000Z', period_end: '2027-01-15T00:00:00.000Z', pay_date: '2027-01-15T00:00:00.000Z' }),
  '/v1/ai/drafts': (name) => ({ id: 'draft-1', status: 'pending_review', ai_confidence: '0.90', ai_reasoning: 'x', created_at: '2026-12-15T10:00:00.000Z', payload: { entry_date: '2026-12-15', description: `${name} borrador`, lines: [] } }),
  '/v1/ai/questions': (name) => ({ id: 'q-1', status: 'pending', question: `${name} pregunta`, context: 'x', created_at: '2026-12-15T10:00:00.000Z' }),
};
let lists: Record<string, Row[]>;
let waits: string;
let held: Array<() => void>;

const text = () => document.body.textContent ?? '';
const press = (name: RegExp) => act(async () => { fireEvent.click(screen.getAllByRole('button', { name })[0]); });
const tab = (name: RegExp) => act(async () => { fireEvent.click(screen.getByRole('tab', { name })); });
const sync = () => act(async () => { fireEvent.click(screen.getByLabelText(/Sincronizar datos desde Mnemosine/i)); });
const letGo = () => act(async () => { const waiting = held; [held, waits] = [[], '']; waiting.forEach((answer) => answer()); await Promise.resolve(); });
/** The value of each field of the page, the lists to choose from included. */
const values = () => Array.from(document.querySelectorAll('input, textarea'), (field) => (field as HTMLInputElement).value);
const type = (label: RegExp, value: string) => act(async () => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); });
const choose = (value: string, at = 0) =>
  act(async () => { fireEvent.change(document.querySelectorAll('input.MuiSelect-nativeInput')[at], { target: { value } }); });
/** Which of the lists of the page is the first one with that label. */
const listOf = (label: RegExp) => {
  const field = screen.getAllByLabelText(label)[0].closest('.MuiTextField-root')?.querySelector('input.MuiSelect-nativeInput');
  return Array.from(document.querySelectorAll('input.MuiSelect-nativeInput')).indexOf(field as HTMLInputElement);
};

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  lists = Object.fromEntries(Object.entries(ROWS).map(([path, row]) => [path, [row('PRIMERO')]]));
  [waits, held] = ['', []];
  window.localStorage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: ENTITY, language: 'es-MX', useGatewayCookie: true }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = new URL(url, 'http://localhost').pathname;
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path.startsWith('/kb/')) return answer([]);
    if (path === '/v1/portfolio') return answer({ data: [{ entity_id: ENTITY, name: 'Entidad', is_active: true }] });
    if (path === waits) await new Promise<void>((go) => held.push(go));
    const data = lists[path] ?? [];
    return answer({ data, pagination: { total_count: data.length } });
  }));
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

const dialogOpen = () => screen.queryByRole('dialog') !== null;
const has = (value: string) => () => values().includes(value);
/** Of each place that keeps something of a row: its page, its list, how it is filled and whether it still holds it. */
const PLACES: Array<[string, string, string, () => Promise<void>, () => boolean]> = [
  ['the account being edited', '/contabilidad', '/v1/accounts', () => press(/Editar cuenta/), dialogOpen],
  ['the account of a line of an entry', '/contabilidad', '/v1/accounts', async () => {
    await tab(/Pólizas y mayor/);
    await press(/Nueva póliza multi-línea/);
    await choose('1020-77', listOf(/^Cuenta$/));
  }, has('1020-77')],
  ['the account of a line, in the manual entry', '/perfil/capturista', '/v1/accounts', () => choose('1020-77', listOf(/Cuenta/)), has('1020-77')],
  ['the account of a rule', '/perfil/configurador', '/v1/accounts', () => choose('1020-77 · PRIMERO banco', listOf(/Cuenta contable destino/)), has('1020-77 · PRIMERO banco')],
  ['the draft being rejected, by the approver', '/perfil/autorizador', '/v1/ai/drafts', async () => { await tab(/IA/); await press(/Rechazar/); }, dialogOpen],
  ['the draft being rejected, in the review', '/asistencia-ia', '/v1/ai/drafts', () => press(/Rechazar/), dialogOpen],
  ['the answer to a question', '/asistencia-ia', '/v1/ai/questions', async () => {
    await tab(/Aclaraciones/);
    await type(/Respuesta o criterio contable/, 'mi respuesta');
  }, has('mi respuesta')],
  ['the customer of an invoice', '/comercial', '/v1/customers', () => press(/Nueva factura CxC/), dialogOpen],
  ['the vendor of a bill', '/comercial', '/v1/vendors', async () => { await tab(/Facturas proveedores/); await press(/Nueva factura CxP/); }, dialogOpen],
  ['the period of a payroll run', '/nomina', '/v1/payroll/pay-periods', () => press(/corrida/i), dialogOpen],
];

/** The page read, another sync that waits for that list, and the place filled meanwhile with the row of before. */
const fill = async (path: string, list: string, how: () => Promise<void>, holds: () => boolean) => {
  window.history.pushState({}, '', path);
  render(<App />);
  await waitFor(() => expect(text()).toContain('Avance de sólo consulta'));
  await sync();
  waits = list;
  await sync();
  expect(held).toHaveLength(1);
  await how();
  expect(holds()).toBe(true);
};

describe('what was filled with a row', { timeout: 60_000 }, () => {
  it.each(PLACES.flatMap(([name, ...place]) => (['is gone', 'says something else'] as const).map((now) => [name, now, ...place] as const)))(
    '%s: when the row %s, it ends, and does not come back with it',
    async (_name, now, path, list, how, holds) => {
      await fill(path, list, how, holds);
      lists[list] = now === 'is gone' ? [] : [ROWS[list]('SEGUNDO')];
      await letGo();
      await waitFor(() => expect(holds()).toBe(false));
      expect(values().join(' ')).not.toContain('PRIMERO');
      expect(text()).not.toContain('PRIMERO');
      lists[list] = [ROWS[list]('PRIMERO')];
      await sync();
      expect(holds()).toBe(false);
    },
  );

  // Control: what a person is writing is not lost because the same was read again.
  it.each(PLACES)('%s: when the same is read again, it stays', async (_name, path, list, how, holds) => {
    await fill(path, list, how, holds);
    await letGo();
    expect(holds()).toBe(true);
  });

  it('the reason of a rejection does not go to the next draft', async () => {
    for (const [path, open] of [['/perfil/autorizador', async () => { await tab(/IA/); await press(/Rechazar/); }], ['/asistencia-ia', () => press(/Rechazar/)]] as const) {
      await fill(path, '/v1/ai/drafts', open, dialogOpen);
      await act(async () => { fireEvent.change(screen.getByRole('dialog').querySelector('textarea, input') as Element, { target: { value: 'motivo de antes' } }); });
      lists['/v1/ai/drafts'] = [{ ...ROWS['/v1/ai/drafts']('SEGUNDO'), id: 'draft-2' }];
      await letGo();
      await waitFor(() => expect(dialogOpen()).toBe(false));
      await press(/Rechazar/);
      expect(values()).not.toContain('motivo de antes');
      cleanup();
      lists['/v1/ai/drafts'] = [ROWS['/v1/ai/drafts']('PRIMERO')];
    }
  });

  it('the bank account that was chosen is not kept when it is gone', async () => {
    const other = { ...ROWS['/v1/accounts']('PRIMERO'), id: 'acc-2', code: '1020-88', name: 'Otro banco' };
    lists['/v1/accounts'].push(other);
    await fill('/bancos', '/v1/accounts', () => choose('acc-2', listOf(/Cuenta bancaria/)), has('acc-2'));
    lists['/v1/accounts'] = [ROWS['/v1/accounts']('PRIMERO')];
    await letGo();
    expect(values()).not.toContain('acc-2');
    lists['/v1/accounts'].push(other);
    await sync();
    expect(values()).not.toContain('acc-2');
  });
});
