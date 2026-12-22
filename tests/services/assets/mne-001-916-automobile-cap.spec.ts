import { describe, it, expect, vi } from 'vitest';
import Decimal from 'decimal.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  baseDeLaVida,
  calculateStraightLine,
  type DepreciationInput,
} from '../../../src/services/assets/depreciation-math.js';
import { inputOnBase, type CriteriosDeCorrida } from '../../../src/services/assets/depreciation.js';
import { automobileTaxBase } from '../../../src/services/assets/asset-service.js';
import { LEGAL_PARAMETERS_SEED } from '../../../src/services/jurisdiction/legal-parameters-seed.js';
import { DepreciationMethod, type FixedAsset } from '../../../src/types/index.js';

/**
 * MNE-001-916 (#1069) · LISR art. 36 fr. II caps the investment in automobiles
 * the tax schedule deducts: 175,000.00 since 2016, 250,000.00 for an electric
 * or hybrid car since 2017 (official texts quoted in migration 396).
 *
 * THE ACCEPTANCE CASE, BY HAND. A car of 400,000.00 at 25 % (art. 34 fr. VI):
 *   without the cap · 400,000.00 × 0.25 = 100,000.00 a year, 8,333.33 a month
 *   with the cap    · 175,000.00 × 0.25 =  43,750.00 a year; a month is
 *                     43,750.00 / 12 = 3,645.8333…, at the cent 3,645.83
 *   the book        · 400,000.00 over 48 months = 8,333.33 a month, unchanged
 */

const car = (over: Partial<DepreciationInput> = {}): DepreciationInput => ({
  acquisition_cost: '400000.0000',
  salvage_value: '0.0000',
  useful_life_months: 48,
  depreciation_start_date: new Date(2026, 0, 1),
  method: DepreciationMethod.STRAIGHT_LINE,
  annual_rate: '0.2500',
  investment_base: 'original_investment',
  ...over,
});

const total = (rows: { depreciation_expense: string }[], n: number): string =>
  rows.slice(0, n).reduce((acc, r) => acc.plus(r.depreciation_expense), new Decimal(0)).toFixed(2);

describe('the tax schedule applies its rate to the deductible investment', () => {
  it('a car of 400,000.00 capped at 175,000.00 deducts 3,645.83 a month and 43,750.00 a year', () => {
    const rows = calculateStraightLine(car({ deductible_investment: '175000.0000' }));
    expect(rows[0].depreciation_expense).toBe('3645.8300');
    expect(total(rows, 12)).toBe('43750.00');
    expect(baseDeLaVida(car({ deductible_investment: '175000.0000' }))).toBe('175000.0000');
    // The life ends on the cap: 48 months add up to 175,000.00 and the card
    // keeps the part the law does not let deduct.
    expect(rows).toHaveLength(48);
    expect(total(rows, 48)).toBe('175000.00');
    expect(rows[47].ending_book_value).toBe('225000.0000');
  });

  it('without a cap the same car deducts 100,000.00 a year, as before', () => {
    const rows = calculateStraightLine(car());
    expect(rows[0].depreciation_expense).toBe('8333.3300');
    expect(total(rows, 12)).toBe('100000.00');
  });

  it('a cap above the cost changes nothing: the base is the cost', () => {
    const rows = calculateStraightLine(car({ acquisition_cost: '150000.0000', deductible_investment: '175000.0000' }));
    expect(baseDeLaVida(car({ acquisition_cost: '150000.0000', deductible_investment: '175000.0000' }))).toBe('150000.0000');
    expect(total(rows, 12)).toBe('37500.00');
  });
});

describe('the run hands the cap to the tax base only', () => {
  const criteria: CriteriosDeCorrida = {
    base: 'vida_util_nif', baseDefinida: false, convencion: 'mes_completo', convencionDefinida: false,
  };
  const asset = {
    id: 'a1',
    acquisition_cost: '400000.0000',
    salvage_value: '0.0000',
    useful_life_months: 48,
    depreciation_start_date: '2026-01-01',
    depreciation_method: DepreciationMethod.STRAIGHT_LINE,
    book_depreciation_method: DepreciationMethod.STRAIGHT_LINE,
    tax_depreciation_method: DepreciationMethod.STRAIGHT_LINE,
    macrs_class: null,
    tax_rate: '0.2500',
    tax_base: '175000.0000',
  } as unknown as FixedAsset;

  it('the tax base gets the deductible investment, the book base never does', () => {
    expect(inputOnBase(asset, 'tasa_lisr', criteria, 1, undefined).deductible_investment).toBe('175000.0000');
    expect(inputOnBase(asset, 'vida_util_nif', criteria, 1, undefined).deductible_investment).toBeUndefined();
    const book = calculateStraightLine(inputOnBase(asset, 'vida_util_nif', criteria, 1, undefined));
    expect(book[0].depreciation_expense).toBe('8333.3300');
    const tax = calculateStraightLine(inputOnBase(asset, 'tasa_lisr', criteria, 1, undefined));
    expect(tax[0].depreciation_expense).toBe('3645.8300');
  });
});

describe('the caps enter by migration 396 and by the seed, with the same rows', () => {
  const caps = LEGAL_PARAMETERS_SEED.filter((p) => p.key.startsWith('income_tax.investment_cap.'));

  it('three dated caps: 130,000.00 (2014), 175,000.00 (2016) and 250,000.00 for electric cars (2017)', () => {
    expect(caps.map((p) => [p.key, p.effectiveFrom, p.value, p.unit])).toEqual([
      ['income_tax.investment_cap.automobile', '2014-01-01', '130000.0000', 'MXN'],
      ['income_tax.investment_cap.automobile', '2016-01-01', '175000.0000', 'MXN'],
      ['income_tax.investment_cap.electric_automobile', '2017-01-01', '250000.0000', 'MXN'],
    ]);
  });

  it('each seed row is the migration row, word for word', () => {
    const sql = readFileSync(
      join(process.cwd(), 'src/database/migrations/396_an_automobile_deducts_up_to_the_art_36_cap.sql'),
      'utf8'
    ).replace(/\s+/g, ' ');
    expect(caps).toHaveLength(3);
    for (const p of caps) {
      const quoted = [p.jurisdiction, p.key, p.effectiveFrom, p.value, p.unit, p.sourceUrl, p.sourceNote]
        .map((v) => `'${String(v).replace(/'/g, "''")}'`);
      expect(sql, `${p.key} ${p.effectiveFrom}`).toContain(`(${quoted.join(', ')})`);
    }
    expect(sql).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
  });
});

describe('--automobile is refused by key where the cap cannot apply', () => {
  it('on an entity that does not keep Mexican books, before reading any cap', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [{ incorporation_country: 'US', accounting_standard: 'us_gaap' }] }) };
    await expect(automobileTaxBase(client as never, 'e1', 'combustion', '2026-01-01', '400000.0000')).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.asset.automobile_not_mexican' },
    });
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it('an unknown kind, naming the kinds, before touching the database', async () => {
    const client = { query: vi.fn() };
    await expect(automobileTaxBase(client as never, 'e1', 'diesel', '2026-01-01', '400000.0000')).rejects.toMatchObject({
      messageKey: { key: 'error.VALIDATION_ERROR.asset.automobile_kind_unknown', params: { value: 'diesel', kinds: 'combustion, electric, hybrid' } },
    });
    expect(client.query).not.toHaveBeenCalled();
  });
});
