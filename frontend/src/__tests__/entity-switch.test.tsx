import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { AppProvider, useApp } from '@/context/AppContext';
import { FiscalCfdiPage } from '@/pages/FiscalCfdiPage';

// MNE-001-1440: a document read for one entity is never shown, nor downloaded, with the name and RFC of another.
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const B_RFC = 'EBE200101AB1';
const entity = (entity_id: string, name: string, rfc?: string) => ({
  entity_id, name, rfc, jurisdiction: 'MX', gaap: 'NIF', currency: 'MXN', is_active: true, current_period: null,
  ended_open_periods: 0, pending_drafts: 0, pending_questions: 0,
});
/** What the API holds of each entity: a pre-registration that says nothing of its receiver, and an invoice. */
const rowsOf = (id: string): Record<string, unknown[]> => ({
  '/v1/xml/pre-registrations': [{
    id: `pre-${id}`, cfdi_uuid: `U-${id}`, document_type: 'bill', emisor_rfc: 'VEN200101AB2', emisor_nombre: `Vendedor de ${id === A ? 'A' : 'B'}`,
    document_date: '2026-12-01T00:00:00.000Z', total_amount: '116.0000', currency_code: 'MXN', status: 'ready', lines: [],
  }],
  '/v1/invoices': [{
    id: `inv-${id}`, invoice_number: `F-${id}`, customer_name: 'Cliente', invoice_date: '2026-12-01T00:00:00.000Z', due_date: '2026-12-31T00:00:00.000Z',
    subtotal: '100.0000', tax_amount: '16.0000', total_amount: '116.0000', amount_due: '0.0000', currency_code: 'MXN', status: 'paid', cfdi_status: null,
  }],
});

let portfolio: unknown[] | 'fails';
let failsFor: string | undefined;
/** Answers held back until the case lets them go. */
let held: Array<() => void> | undefined;
let app: ReturnType<typeof useApp>;
const Probe = () => {
  app = useApp();
  return null;
};

beforeEach(() => {
  portfolio = [entity(A, 'Entidad A'), entity(B, 'Entidad B', B_RFC)];
  failsFor = undefined;
  held = undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url, 'http://localhost').pathname;
    const asked = new Headers(init.headers).get('x-entity-id') ?? '';
    if (path !== '/v1/portfolio' && held) await new Promise<void>((go) => held!.push(go));
    const data = path === '/v1/portfolio' ? portfolio : asked === failsFor ? 'fails' : (rowsOf(asked)[path] ?? []);
    return data === 'fails' ? new Response('{}', { status: 500 }) : new Response(JSON.stringify({ data }), { status: 200 });
  }));
  render(
    <MemoryRouter>
      <AppProvider>
        <Probe />
        <FiscalCfdiPage />
      </AppProvider>
    </MemoryRouter>,
  );
  act(() => app.updateApiConfig({ mode: 'live', baseUrl: 'http://localhost:3000', entityId: A }));
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

const sync = () => act(async () => app.syncFromLiveApi());
const shown = () => ({ entity: app.activeEntity.name, documents: [...app.cfdiPreRegs, ...app.invoices].map((d) => d.id) });

describe('the entity on screen changes', { timeout: 30_000 }, () => {
  it('before the next sync, no document of the previous one is left', async () => {
    await sync();
    expect(shown()).toEqual({ entity: 'Entidad A', documents: [`pre-${A}`, `inv-${A}`] });
    expect(document.body.textContent).toContain('Vendedor de A');

    act(() => app.setActiveEntityId(B));
    expect(shown()).toEqual({ entity: 'Entidad B', documents: [] });
    expect(document.body.textContent).not.toContain('Vendedor de A');
    await sync();
    expect(shown()).toEqual({ entity: 'Entidad B', documents: [`pre-${B}`, `inv-${B}`] });
  });

  it('and when the documents of the new one cannot be read, there are none', async () => {
    await sync();
    act(() => app.updateApiConfig({ entityId: B }));
    failsFor = B;
    await sync();
    expect(shown()).toEqual({ entity: 'Entidad B', documents: [] });
  });

  it('an answer for the previous one that arrives late is not taken', async () => {
    await sync();
    held = [];
    let late!: Promise<void>;
    await act(async () => { late = app.syncFromLiveApi(); });
    await vi.waitFor(() => expect(held!.length).toBeGreaterThan(10));
    const answers = held;
    held = undefined;
    act(() => app.setActiveEntityId(B));
    await sync();
    await act(async () => { answers.forEach((go) => go()); await late; });
    expect(shown()).toEqual({ entity: 'Entidad B', documents: [`pre-${B}`, `inv-${B}`] });
    expect(app.liveSyncing).toBe(false);
  });

  it('nor one that arrives back in the demo', async () => {
    held = [];
    let late!: Promise<void>;
    await act(async () => { late = app.syncFromLiveApi(); });
    await vi.waitFor(() => expect(held!.length).toBeGreaterThan(10));
    act(() => app.updateApiConfig({ mode: 'demo' }));
    const demo = shown();
    await act(async () => { held!.forEach((go) => go()); await late; });
    expect(shown()).toEqual(demo);
  });

  it.each([{ baseUrl: 'http://localhost:4000' }, { token: 'another person' }])('with another server or person (%j) nothing stays', async (patch) => {
    await sync();
    act(() => app.updateApiConfig(patch));
    expect(shown().documents).toEqual([]);
    expect(app.entities).toEqual([]);
  });

  it('an id that is not in the list never gets the name and the RFC of the first one', async () => {
    portfolio = [entity(B, 'Entidad B', B_RFC)];
    await sync();
    expect(shown().entity).toBe('Entidad B');
    portfolio = 'fails';
    act(() => app.updateApiConfig({ entityId: A }));
    await sync();
    expect(shown().documents).toEqual([`pre-${A}`, `inv-${A}`]);
    expect(app.activeEntity.rfc).toBeUndefined();
    expect(shown().entity).not.toBe('Entidad B');
  });
});
