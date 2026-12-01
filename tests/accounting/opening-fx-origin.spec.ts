import { describe, it, expect } from 'vitest';
import {
  applyAccountOrigins,
  applyDocumentOrigins,
  cutoffDay,
  openingFxRatePolicy,
  originCurrencies,
  statesOrigin,
  type CutoffRate,
  type OriginContext,
} from '../../src/services/accounting/opening-fx-origin.js';
import type { OpeningDocument, OpeningFinding, OpeningLine, OpeningPlan } from '../../src/services/accounting/opening-balance.js';
import { t } from '../../src/i18n/index.js';

// ============================================================
// MNE-001-865 · #1078 · the origin of an opening balance in another currency,
// by hand. A dollar bank of 185,000.00 holding USD 10,000.00 implies
// 185,000.00 ÷ 10,000.00 = 18.5; at the cut day's 18.40 it would be
// 184,000.00, 1,000.00 short of what the source holds.
// ============================================================

const line = (code: string, debit: string | null, credit: string | null = null): OpeningLine => ({
  code,
  accountId: `id-${code}`,
  debit,
  credit,
  description: `Apertura 2026 · ${code}`,
});
const plan = (lines: OpeningLine[], control: string[] = []): Pick<OpeningPlan, 'lines' | 'control'> => ({
  lines,
  control: control.map((code) => ({
    code, name: code, kind: 'cxc', residual: '0.0000', detalle: '0.0000', documentos: 0, cubierto: true,
  })),
});
const BANK = line('102-002', '185000.0000');
const CAPITAL = line('301', null, '185000.0000');
const IMPLIED: OriginContext = { functionalCurrency: 'MXN', policy: 'implied_by_book_value', cutoffRates: new Map() };
const atCutoff = (rate: string): OriginContext => ({
  functionalCurrency: 'MXN',
  policy: 'closing_rate_at_cutoff',
  cutoffRates: new Map<string, CutoffRate>([['USD', { rate, source: 'dof', date: '2025-12-31' }]]),
});
const usd = (foreignAmount: string, account = '102-002') => ({ account, currency: 'USD', foreignAmount });
const rules = (r: { findings: readonly OpeningFinding[] }) => r.findings.map((f) => [f.regla, f.numCta]);

describe('opening_fx_rate = implied_by_book_value', () => {
  it('USD 10,000.00 booked at 185,000.00 carries 18.5, and the other lines are untouched', () => {
    const r = applyAccountOrigins(plan([BANK, CAPITAL]), [usd('10000.00')], IMPLIED);
    expect(r.findings).toEqual([]);
    expect(r.lines).toEqual([
      { ...BANK, origin: { currency: 'USD', foreignAmount: '10000.0000', exchangeRate: '18.5' } },
      CAPITAL,
    ]);
    expect(r.lines[1]).toBe(CAPITAL);
  });

  it('a rate that does not end is cut half-up at ten decimals and still gives the pesos back: 200.00 ÷ 3 = 66.6666666667', () => {
    const r = applyAccountOrigins(plan([line('102-002', '200.0000')]), [usd('3.00')], IMPLIED);
    expect(r.lines[0].origin).toEqual({ currency: 'USD', foreignAmount: '3.0000', exchangeRate: '66.6666666667' });
  });

  it('an overdrawn dollar bank takes the credit side: USD 100.00 for 1,850.00 credit is 18.5', () => {
    const r = applyAccountOrigins(plan([line('102-002', null, '1850.0000')]), [usd('100')], IMPLIED);
    expect(r.lines[0].origin).toEqual({ currency: 'USD', foreignAmount: '100.0000', exchangeRate: '18.5' });
  });

  it('the currency is read in any case: "usd" is USD', () => {
    const r = applyAccountOrigins(plan([BANK]), [{ account: '102-002', currency: ' usd ', foreignAmount: '10000.00' }], IMPLIED);
    expect(r.lines[0].origin?.currency).toBe('USD');
  });

  it('no rate of ten decimals gives 5,550,000,000.01 back for USD 300,000,000.00: refused, naming both figures', () => {
    const r = applyAccountOrigins(plan([line('102-002', '5550000000.0100')]), [usd('300000000.00')], IMPLIED);
    expect(r.lines[0].origin).toBeUndefined();
    expect(r.findings).toEqual([
      expect.objectContaining({
        regla: 'APE-FX-RATE', severidad: 'bloquea', numCta: '102-002',
        messageKey: {
          key: 'migration.opening.fx_rate',
          params: { account: '102-002', book: '5550000000.01', foreign: '300000000.00', currency: 'USD' },
        },
      }),
    ]);
  });
});

describe('opening_fx_rate = closing_rate_at_cutoff', () => {
  it('at the cut day\'s 18.50 the 185,000.00 foots, and the line carries the published rate', () => {
    const r = applyAccountOrigins(plan([BANK]), [usd('10000.00')], atCutoff('18.5000000000'));
    expect(r.findings).toEqual([]);
    expect(r.lines[0].origin).toEqual({ currency: 'USD', foreignAmount: '10000.0000', exchangeRate: '18.5000000000' });
  });

  it('at 18.40 the dollars are 184,000.00, 1,000.00 short of the book: refused with every figure', () => {
    const r = applyAccountOrigins(plan([BANK]), [usd('10000.00')], atCutoff('18.4000000000'));
    expect(r.lines[0].origin).toBeUndefined();
    expect(r.findings).toEqual([
      expect.objectContaining({
        regla: 'APE-FX-NOT-AT-CLOSING-RATE', severidad: 'bloquea', numCta: '102-002',
        messageKey: {
          key: 'migration.opening.fx_not_at_closing_rate',
          params: {
            account: '102-002', foreign: '10000.00', currency: 'USD', rate: '18.4000000000', source: 'dof',
            date: '2025-12-31', expected: '184000.00', book: '185000.00', gap: '1000.00',
          },
        },
      }),
    ]);
    expect(t('migration.opening.fx_not_at_closing_rate', r.findings[0].messageKey?.params ?? {})).toContain('1000.00 apart');
  });

  it('a currency whose cut-day rate was not read is a bug of the caller, not a silent default', () => {
    expect(() => applyAccountOrigins(plan([BANK]), [usd('10000.00')], { ...atCutoff('18.5'), cutoffRates: new Map() })).toThrow(
      /No cutoff rate was read for USD/
    );
  });
});

describe('what stops an origin, by key, nothing applied', () => {
  it('an account with no line of its own, twice, a control account, pesos, and bad amounts', () => {
    const r = applyAccountOrigins(
      plan([BANK, line('102-001', '100.0000'), line('105-001', '50.0000'), line('102-003', '10.0000'), line('102-004', '10.0000')], ['105-001']),
      [
        usd('10000.00'),
        usd('10000.00'),
        usd('1.00', '102'),
        usd('50.00', '105-001'),
        { account: '102-001', currency: 'MXN', foreignAmount: '100.00' },
        { account: '102-003', currency: 'US', foreignAmount: '1.00' },
        usd('0', '102-004'),
      ],
      IMPLIED
    );
    expect(rules(r)).toEqual([
      ['APE-FX-TWICE', '102-002'],
      ['APE-FX-NO-BALANCE', '102'],
      ['APE-FX-CONTROL-ACCOUNT', '105-001'],
      ['APE-FX-CURRENCY', '102-001'],
      ['APE-FX-CURRENCY', '102-003'],
      ['APE-FX-AMOUNT', '102-004'],
    ]);
    expect(r.findings.every((f) => f.severidad === 'bloquea' && f.messageKey !== undefined)).toBe(true);
    expect(r.findings[3].messageKey?.params).toEqual({ account: '102-001', currency: 'MXN', functional: 'MXN' });
    // The first statement of 102-002 still applies: the second is the one named.
    expect(r.lines.filter((l) => l.origin !== undefined).map((l) => l.code)).toEqual(['102-002']);
  });

  it.each([
    ['-10.00', 'USD', 2],
    ['abc', 'USD', 2],
    ['10.001', 'USD', 2],
    ['10.5', 'JPY', 0],
  ])('foreignAmount %s of %s is refused at its own minor unit (%i decimals)', (amount, currency, decimals) => {
    const r = applyAccountOrigins(plan([BANK]), [{ account: '102-002', currency, foreignAmount: amount }], IMPLIED);
    expect(r.findings).toEqual([
      expect.objectContaining({
        regla: 'APE-FX-AMOUNT',
        messageKey: { key: 'migration.opening.fx_amount', params: { account: '102-002', amount, currency, decimals } },
      }),
    ]);
  });

  it('a document line of the account is not the account\'s own line', () => {
    const doc = { ...line('105-001', '50.0000'), documento: { cuenta: '105-001', documento: 'A-1', contraparte: 'X', fecha: '2025-12-01', importe: '50.00' } };
    expect(rules(applyAccountOrigins(plan([doc]), [usd('2.00', '105-001')], IMPLIED))).toEqual([['APE-FX-CONTROL-ACCOUNT', '105-001']]);
  });

  it('a row of the JSON file with fields missing or of another type is named, not thrown', () => {
    const rows = [{}, { account: '102-002' }, { account: '102-001', currency: 'USD' }] as unknown as Parameters<typeof applyAccountOrigins>[1];
    const r = applyAccountOrigins(plan([BANK, line('102-001', '100.0000')]), rows, IMPLIED);
    expect(r.findings.map((f) => [f.regla, f.messageKey?.params])).toEqual([
      ['APE-FX-NO-BALANCE', { account: '' }],
      ['APE-FX-CURRENCY', { account: '102-002', currency: '', functional: 'MXN' }],
      ['APE-FX-AMOUNT', { account: '102-001', amount: '', currency: 'USD', decimals: 2 }],
    ]);
  });

  it('a JSON number is read as the amount it writes: 10000 is USD 10,000.00', () => {
    const rows = [{ account: '102-002', currency: 'USD', foreignAmount: 10000 }] as unknown as Parameters<typeof applyAccountOrigins>[1];
    expect(applyAccountOrigins(plan([BANK]), rows, IMPLIED).lines[0].origin?.exchangeRate).toBe('18.5');
  });

  it('no origins, no work: the lines come back as they were', () => {
    const r = applyAccountOrigins(plan([BANK]), [], IMPLIED);
    expect(r).toEqual({ lines: [BANK], findings: [] });
  });
});

// ------------------------------------------------------------
// Part 2: an open document of --subledger in dollars. USD 10,000.00 booked at
// 172,345.00 implies 172,345.00 ÷ 10,000.00 = 17.2345; at the cut day's FIX of
// 17.30 it would be 173,000.00, 655.00 more than the source holds.
// ------------------------------------------------------------

describe('applyDocumentOrigins', () => {
  const docLine = (p: Partial<OpeningDocument>, debit: string | null = '172345.0000', credit: string | null = null): OpeningLine => {
    const document: OpeningDocument = {
      cuenta: '105-001', documento: 'C-1', contraparte: 'Northwind', fecha: '2025-11-20', importe: '172345.00', ...p,
    };
    return { ...line(document.cuenta, debit, credit), documento: document };
  };
  const C1 = docLine({ currency: 'USD', foreignAmount: '10000.00' });

  it('a customer document of USD 10,000.00 for 172,345.00 carries 17.2345; a document in pesos is the same object', () => {
    const inMxn = docLine({ documento: 'C-2' });
    const r = applyDocumentOrigins([C1, inMxn, BANK], IMPLIED);
    expect(r.findings).toEqual([]);
    expect(r.lines).toEqual([{ ...C1, origin: { currency: 'USD', foreignAmount: '10000.0000', exchangeRate: '17.2345' } }, inMxn, BANK]);
    expect(r.lines[1]).toBe(inMxn);
  });

  it('a vendor document on the credit side takes its origin there', () => {
    const f1 = docLine({ cuenta: '201-001', documento: 'F-1', currency: 'usd', foreignAmount: '10000.00' }, null, '172345.0000');
    expect(applyDocumentOrigins([f1], IMPLIED).lines[0].origin).toEqual({
      currency: 'USD', foreignAmount: '10000.0000', exchangeRate: '17.2345',
    });
  });

  it('at the cut day\'s FIX of 17.30 the dollars are 173,000.00: refused, naming the document and the 655.00', () => {
    const r = applyDocumentOrigins([C1], atCutoff('17.3000000000'));
    expect(r.lines[0].origin).toBeUndefined();
    expect(r.findings).toEqual([
      expect.objectContaining({
        regla: 'APE-FX-NOT-AT-CLOSING-RATE', severidad: 'bloquea', numCta: '105-001',
        messageKey: {
          key: 'migration.opening.fx_not_at_closing_rate',
          params: {
            account: '105-001 · C-1', foreign: '10000.00', currency: 'USD', rate: '17.3000000000', source: 'dof',
            date: '2025-12-31', expected: '173000.00', book: '172345.00', gap: '655.00',
          },
        },
      }),
    ]);
  });

  it('a document in dollars without its dollars, dollars without a currency, or pesos with an amount: refused by key', () => {
    const r = applyDocumentOrigins(
      [
        docLine({ documento: 'C-1', currency: 'USD' }),
        docLine({ documento: 'C-2', foreignAmount: '10000.00' }),
        docLine({ documento: 'C-3', currency: 'MXN', foreignAmount: '10000.00' }),
        docLine({ documento: 'C-4', currency: 'US' }),
      ],
      IMPLIED
    );
    expect(r.findings.map((f) => [f.regla, f.messageKey?.key, f.messageKey?.params])).toEqual([
      ['APE-FX-AMOUNT', 'migration.opening.fx_document_without_amount', { document: '105-001 · C-1', currency: 'USD', book: '172345.00' }],
      ['APE-FX-CURRENCY', 'migration.opening.fx_currency', { account: '105-001 · C-2', currency: '', functional: 'MXN' }],
      ['APE-FX-CURRENCY', 'migration.opening.fx_currency', { account: '105-001 · C-3', currency: 'MXN', functional: 'MXN' }],
      ['APE-FX-CURRENCY', 'migration.opening.fx_currency', { account: '105-001 · C-4', currency: 'US', functional: 'MXN' }],
    ]);
    expect(r.lines.every((l) => l.origin === undefined)).toBe(true);
    expect(t('migration.opening.fx_document_without_amount', r.findings[0].messageKey?.params ?? {})).toContain(
      '"105-001 · C-1" is in USD'
    );
  });

  it('which documents state an origin: another currency, or a foreign amount', () => {
    const d = (p: Partial<OpeningDocument>) => ({ cuenta: '105-001', documento: 'A', contraparte: 'X', fecha: '2025-12-01', importe: '1', ...p });
    expect([d({}), d({ currency: ' mxn ' }), d({ currency: 'usd' }), d({ foreignAmount: '1' })].map((x) => statesOrigin(x, 'MXN'))).toEqual([
      false, false, true, true,
    ]);
  });
});

describe('the helpers', () => {
  it('the key falls to its default on anything but closing_rate_at_cutoff', () => {
    expect(openingFxRatePolicy('closing_rate_at_cutoff')).toBe('closing_rate_at_cutoff');
    expect(openingFxRatePolicy('implied_by_book_value')).toBe('implied_by_book_value');
    expect(openingFxRatePolicy(undefined)).toBe('implied_by_book_value');
    expect(openingFxRatePolicy('contabilizar')).toBe('implied_by_book_value');
  });

  it('the cut day is the last of the declared month, Mes 13 closing December', () => {
    expect(cutoffDay('2025', '12')).toBe('2025-12-31');
    expect(cutoffDay('2025', '13')).toBe('2025-12-31');
    expect(cutoffDay('2025', '06')).toBe('2025-06-30');
    expect(cutoffDay('2024', '02')).toBe('2024-02-29');
  });

  it('the currencies to read are the valid foreign ones, once each', () => {
    expect(originCurrencies([usd('1'), usd('2', 'x'), { account: 'y', currency: 'eur', foreignAmount: '1' }, { account: 'z', currency: 'MXN', foreignAmount: '1' }, { account: 'w', currency: '??', foreignAmount: '1' }], 'MXN')).toEqual(['USD', 'EUR']);
    // Part 2: a document's currency counts too, and one that states none does not.
    expect(originCurrencies([{ currency: 'CAD' }, {}, { currency: 'usd' }], 'MXN')).toEqual(['CAD', 'USD']);
  });
});
