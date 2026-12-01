import { describe, it, expect } from 'vitest';
import {
  BASE_CHART_MX,
  CATALOGO_UNIVERSAL,
  ESTRATO_FISCAL_NEUTRO,
  US_FISCAL_STRATUM,
  catalogoBasePara,
} from '../../../src/services/accounting/chart-seed.js';
import { fiscalStratumOf } from '../../../src/services/jurisdiction/jurisdiction.js';

// ============================================================
// MNE-001-329 (J0.5, #123): the chart a US entity is born with.
//
// Three strata, chosen by the entity's jurisdiction: Mexican books get the
// Mexican chart exactly as before; a US entity gets its own stratum, with
// sales tax payable and the income-tax accounts MNE-001-334 reads; any other
// country keeps the neutral one.
// ============================================================

const MX = { incorporation_country: 'MX', accounting_standard: 'mx_nif' };
const US = { incorporation_country: 'US', accounting_standard: 'us_gaap' };

/** The fourteen codes of the Mexican stratum, written out by hand. */
const MEXICAN_STRATUM = [
  '2202', '2203', '2204', '2205', '6116', '6117', '6410', '3150',
  '1111', '1112', '1130', '2120', '2130', '2140',
];

describe('fiscalStratumOf: which fiscal stratum an entity is seeded with', () => {
  it.each([
    ['MX', 'mx_nif', 'MX'],
    ['MX', null, 'MX'],
    [null, null, 'MX'],
    ['  ', null, 'MX'],
    ['US', 'us_gaap', 'US'],
    ['USA', null, 'US'],
    [' us ', 'ifrs', 'US'],
    // A Delaware company keeping NIF books keeps the Mexican chart, as today.
    ['US', 'mx_nif', 'MX'],
    // A Canadian one is neither: the neutral stratum, as today.
    ['CA', 'ifrs', 'neutral'],
    ['DE', null, 'neutral'],
  ])('country %j, books %j → %s', (country, books, stratum) => {
    expect(fiscalStratumOf({ incorporation_country: country, accounting_standard: books })).toBe(stratum);
  });
});

describe('a Mexican entity gets exactly the chart it got before', () => {
  it('is the same array, for Mexican books on any country and for an entity that says nothing', () => {
    expect(catalogoBasePara(MX)).toBe(BASE_CHART_MX);
    expect(catalogoBasePara({ incorporation_country: 'US', accounting_standard: 'mx_nif' })).toBe(BASE_CHART_MX);
    expect(catalogoBasePara({})).toBe(BASE_CHART_MX);
  });

  it('carries the Mexican stratum and none of the US accounts', () => {
    const codes = catalogoBasePara(MX).map((c) => c.code);
    for (const code of MEXICAN_STRATUM) expect(codes, code).toContain(code);
    for (const code of ['2131', '2132', '6420', '1115', '2135']) expect(codes, code).not.toContain(code);
  });
});

describe('a non-Mexican, non-US entity keeps the neutral stratum', () => {
  it('is the universal chart and the three neutral accounts, as before', () => {
    expect(catalogoBasePara({ incorporation_country: 'CA', accounting_standard: 'ifrs' })).toEqual([
      ...CATALOGO_UNIVERSAL,
      ...ESTRATO_FISCAL_NEUTRO,
    ]);
    expect(ESTRATO_FISCAL_NEUTRO.map((c) => c.code)).toEqual(['1115', '1136', '2135']);
  });
});

describe('a US entity gets the US stratum', () => {
  const chart = catalogoBasePara(US);
  const byCode = new Map(chart.map((c) => [c.code, c]));

  it('has no Mexican tax account and no account named for IVA, ISR or pesos', () => {
    for (const code of MEXICAN_STRATUM) expect(byCode.has(code), code).toBe(false);
    expect(chart.filter((c) => /\bIVA\b|\bISR\b|MXN|PTU/.test(c.name)).map((c) => c.name)).toEqual([]);
  });

  it('has its bank and its sales tax payable', () => {
    expect(byCode.get('1115')?.name).toBe('Cuenta Bancaria Operativa');
    expect(byCode.get('2135')).toMatchObject({ name: 'Impuesto sobre Ventas por Pagar', type: 'liability', balance: 'credit' });
  });

  it('has the federal and state income tax payable, current liabilities under 2100', () => {
    for (const [code, name] of [
      ['2131', 'Federal Income Tax Payable'],
      ['2132', 'State Income Tax Payable'],
    ]) {
      expect(byCode.get(code), code).toMatchObject({
        name, type: 'liability', sub: 'current_liability', fs: 'current_liabilities', balance: 'credit', parent: '2100',
      });
    }
  });

  it('has the income-tax expense in the tax category, apart from operating expenses', () => {
    expect(byCode.get('6420')).toMatchObject({
      name: 'Income Tax Expense', type: 'expense', fs: 'tax', balance: 'debit', parent: '6000',
    });
  });

  it('the stratum itself brings no creditable purchase tax (MNE-001-988)', () => {
    expect(US_FISCAL_STRATUM.map((c) => c.code)).toEqual(['1115', '2135', '2131', '2132', '6420']);
  });

  it('every parent precedes its child, so the seed resolves parent_id in one pass', () => {
    const seen = new Set<string>();
    for (const c of chart) {
      if (c.parent) expect(seen.has(c.parent), `${c.code} before ${c.parent}`).toBe(true);
      seen.add(c.code);
    }
  });
});
