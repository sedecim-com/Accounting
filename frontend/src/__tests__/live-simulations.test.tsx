import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AppProvider, useApp } from '@/context/AppContext';
import { AssetsInventoryPage } from '@/pages/AssetsInventoryPage';
import { READ_ONLY_CONSOLE } from '@/services/mnemosine-api';

// MNE-001-1440: with real data the console simulates nothing. What only lives in this browser runs in the demo.
type App = ReturnType<typeof useApp>;
let app: App;
const Probe = () => {
  app = useApp();
  return null;
};
const open = (mode: 'live' | 'demo') => {
  render(
    <MemoryRouter>
      <AppProvider>
        <Probe />
        <AssetsInventoryPage />
      </AppProvider>
    </MemoryRouter>,
  );
  act(() => app.updateApiConfig({ mode }));
};
/** Everything the console holds, without the functions. */
const held = () => JSON.stringify(app);

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('no network in this test'))));
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

const asset = {
  asset_code: 'AF-1', name: 'Equipo', category: 'computo', acquisition_date: '2026-01-01', original_cost: 12000,
  monthly_dep_nif: 100, monthly_dep_fiscal: 100, accumulated_dep_nif: 0, accumulated_dep_fiscal: 0, status: 'active',
} as unknown as Parameters<App['addFixedAsset']>[0];
const line = { date: '2026-12-01', description: 'x', amount: 1, type: 'debit', match_status: 'unmatched' } as unknown as Parameters<App['importBankLines']>[0][0];
const document_ = { filename: 'a.pdf', doc_kind: 'factura_pdf', ocr_confidence: 1 } as unknown as Parameters<App['uploadOcrDocument']>[0];
const rule = { rule_name: 'r', match_pattern: 'p', target_account: '1' } as unknown as Parameters<App['proposeAutoRule']>[0];

const SIMULATIONS: Array<[string, () => unknown]> = [
  ['addFixedAsset', () => app.addFixedAsset(asset)],
  ['runMonthlyDepreciation', () => app.runMonthlyDepreciation()],
  ['importBankLines', () => app.importBankLines([line])],
  ['matchBankLine', () => app.matchBankLine('x', 'POL-1')],
  ['resolveBlockerDemo', () => app.resolveBlockerDemo('x')],
  ['uploadOcrDocument', () => app.uploadOcrDocument(document_)],
  ['submitOcrForApproval', () => app.submitOcrForApproval('x')],
  ['reviewOcrDocument', () => app.reviewOcrDocument('x', 'approved')],
  ['proposeAutoRule', () => app.proposeAutoRule(rule)],
  ['reviewRuleProposal', () => app.reviewRuleProposal('x', 'approved')],
];

describe('the simulations of the console', { timeout: 30_000 }, () => {
  it.each(SIMULATIONS)('with real data %s changes nothing and says where it is done', async (_name, run) => {
    open('live');
    const before = held();
    await act(async () => void (await run()));
    expect(held()).toBe(before);
    expect(screen.getByText(READ_ONLY_CONSOLE)).toBeTruthy();
  });

  it('with real data the depreciation button adds no journal entry', async () => {
    open('live');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Ejecutar depreciación mensual/ })));
    expect(app.journalEntries).toEqual([]);
    expect(document.body.textContent).not.toMatch(/contabilizada como/);
  });

  it('in the demo they go on working', async () => {
    open('demo');
    const entries = app.journalEntries.length;
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Ejecutar depreciación mensual/ })));
    expect(app.journalEntries).toHaveLength(entries + 1);
    expect(app.journalEntries[0].status).toBe('posted');

    const pending = app.ocrDocuments.find((d) => d.doc_kind !== 'estado_cuenta_pdf')!;
    act(() => app.reviewOcrDocument(pending.id, 'approved'));
    expect(app.journalEntries).toHaveLength(entries + 2);
  });
});
