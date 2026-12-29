import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AppProvider, useApp } from '@/context/AppContext';
import { AssetsInventoryPage } from '@/pages/AssetsInventoryPage';
import { BankingPage } from '@/pages/BankingPage';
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

describe('a bank statement whose file is still being read', { timeout: 30_000 }, () => {
  /** The browser reads the file until the case says it ended. */
  let ends: () => void;
  const choose = async (mode: 'live' | 'demo') => {
    vi.stubGlobal('FileReader', class {
      result = 'fecha,concepto,referencia,importe\n2026-12-01,Deposito del archivo,REF-1,10';
      onload?: () => void;
      readAsText() { ends = () => this.onload?.(); }
    });
    render(<MemoryRouter><AppProvider><Probe /><BankingPage /></AppProvider></MemoryRouter>);
    act(() => app.updateApiConfig({ mode }));
    fireEvent.click(screen.getByRole('button', { name: /Importar/ }));
    const input = document.querySelector('input[type="file"]')!;
    await act(async () => { fireEvent.change(input, { target: { files: [new File(['x'], 'estado.csv')] } }); });
  };
  const imported = () => app.bankLines.filter((l) => l.description === 'Deposito del archivo');
  const saysItImported = () => /importados al staging/.test(document.body.textContent ?? '');

  it('in a demo that stays, imports its row', async () => {
    await choose('demo');
    act(() => ends());
    expect(imported()).toHaveLength(1);
    expect(saysItImported()).toBe(true);
  });

  it('with real data, imports none', async () => {
    await choose('live');
    act(() => ends());
    expect(app.bankLines).toEqual([]);
    expect(saysItImported()).toBe(false);
  });

  it.each([[['live']], [['live', 'demo']]] as Array<[Array<'live' | 'demo'>]>)('begun in the demo and ended after %j, imports none and says so', async (modes) => {
    await choose('demo');
    for (const mode of modes) act(() => app.updateApiConfig({ mode }));
    const before = JSON.stringify(app.bankLines);
    act(() => ends());
    expect(JSON.stringify(app.bankLines)).toBe(before);
    expect(imported()).toEqual([]);
    expect(saysItImported()).toBe(false);
    expect(document.body.textContent).toContain(modes.at(-1) === 'live' ? READ_ONLY_CONSOLE : 'Cambiaste de modo antes de que terminara');
  });
});
