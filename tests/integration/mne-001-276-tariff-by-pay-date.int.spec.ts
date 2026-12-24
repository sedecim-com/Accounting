import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase } from '../../src/database/connection.js';
import { getBrackets } from '../../src/services/payroll/tax-engine/tax-tables.js';
import { MexicoIsrCalculator } from '../../src/services/payroll/mx/isr-calculator.js';
import { UsStateSitCalculator } from '../../src/services/payroll/usa/state/state-tax-calculator.js';
import { UsLocalTaxCalculator } from '../../src/services/payroll/usa/local/local-tax-calculator.js';
import { UsFederalFitCalculator } from '../../src/services/payroll/usa/federal/fit-calculator.js';
import type { TaxInput } from '../../src/services/payroll/tax-engine/tax-engine.interface.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';

// ============================================================
// MNE-001-276 (#1402) · THE TARIFF IN FORCE ON THE PAY DATE
//
// Two tables in one year, the first until 30 June and the second from 1 July.
// The lookup went by year, so it returned the brackets of both together and
// kept them for the whole year under one cache key.
//
// The tables are made up, one flat bracket each, in years nobody uses: 10 %
// in the first half and 20 % in the second. On a base of 1 000.00 the tax is
// (1 000.00 - 0.01) x 10 % = 100.00, or 200.00 in the second half.
// ============================================================

apartarCatalogos('tax_tables', 'tax_parameters');

/** One flat bracket from 0.01, in force from `from` to `to`. */
async function table(
  jurisdiction: string, type: string, frequency: string, rate: string, from: string, to: string | null, status: string | null = null
): Promise<void> {
  await query(
    `INSERT INTO tax_tables (jurisdiction, tax_type, tax_year, filing_status, pay_frequency, bracket_order,
                             bracket_low, bracket_high, rate, base_tax, effective_from, effective_to)
     VALUES ($1, $2, EXTRACT(YEAR FROM $6::date)::int, $3, $4, 1, 0.01, NULL, $5, 0, $6, $7)`,
    [jurisdiction, type, status, frequency, rate, from, to]
  );
}

const paid = (pay_date: string | undefined, more: Partial<TaxInput> = {}): TaxInput => ({
  taxable_wages: 1000, pay_frequency: 'monthly', tax_year: 2091, pay_date, ...more,
});

beforeAll(async () => {
  await table('MX', 'isr', 'monthly', '0.10', '2091-01-01', '2091-06-30');
  await table('MX', 'isr', 'monthly', '0.20', '2091-07-01', null);
  await table('MX', 'isr', 'weekly', '0.10', '2091-01-01', null);
  await table('MX', 'isr', 'weekly', '0.20', '2091-07-01', null);
  for (const [jurisdiction, type] of [
    ['US-CA', 'sit'], ['US-NYC', 'local'], ['US-FEDERAL', 'fit'], ['US-FEDERAL', 'fit_w4_step2_checkbox'],
  ]) {
    await table(jurisdiction, type, 'annual', '0.10', '2091-01-01', '2091-06-30', 'single');
    await table(jurisdiction, type, 'annual', '0.20', '2091-07-01', '2091-12-31', 'single');
  }
  await query(
    `INSERT INTO tax_parameters (jurisdiction, tax_year, params, effective_from, effective_to)
     VALUES ('US-CA', 2091, '{}', '2091-01-01', '2091-12-31'), ('US-NYC', 2091, '{}', '2091-01-01', '2091-12-31')`
  );
});

afterAll(async () => {
  await closeDatabase();
});

describe('two tables in one year', () => {
  it('ACCEPTANCE: the ISR paid on 30 June uses the first and the one paid on 1 July the second, in either order', async () => {
    const isr = new MexicoIsrCalculator();
    // The later day first: a cache keyed by year would answer June with July.
    expect((await isr.calculate(paid('2091-07-01'))).tax_amount).toBe(200);
    expect((await isr.calculate(paid('2091-06-30'))).tax_amount).toBe(100);
    expect((await isr.calculate(paid('2091-07-01'))).tax_amount).toBe(200);
    expect(await getBrackets('MX', 'isr', '2091-06-30', null, 'monthly')).toHaveLength(1);
  });

  it('the period label does not choose: a December 2090 period paid in January 2091 uses the 2091 table', async () => {
    expect((await new MexicoIsrCalculator().calculate(paid('2091-01-05', { tax_year: 2090 }))).tax_amount).toBe(100);
  });

  it('without a pay date it is the last day of the tax year, never today', async () => {
    expect((await new MexicoIsrCalculator().calculate(paid(undefined))).tax_amount).toBe(200);
  });

  it('ACCEPTANCE: the state, local, federal and Step 2 checkbox tables go by the pay date too', async () => {
    const single = { filing_status: 'single' as const, fit_w4: { line1gMarriedJointly: 0, line1gOther: 0, allowance: 0 } };
    const checkbox = { ...single, w4_data: { filing_status: 'single' as const, multiple_jobs_box: true, form_year: 2026 } };
    for (const [calc, more] of [
      [new UsStateSitCalculator('CA'), single],
      [new UsLocalTaxCalculator('US-NYC'), single],
      [new UsFederalFitCalculator(), single],
      [new UsFederalFitCalculator(), checkbox],
    ] as const) {
      const june = await calc.calculate(paid('2091-06-30', more));
      const july = await calc.calculate(paid('2091-07-01', more));
      expect([june.tax_amount, july.tax_amount], calc.jurisdiction).toEqual([100, 200]);
    }
  });
});

describe('a table is never guessed', () => {
  it('ACCEPTANCE: two tables in force on the same day are refused by key, naming both start days', async () => {
    const day = '2091-08-15';
    await expect(new MexicoIsrCalculator().calculate(paid(day, { pay_frequency: 'weekly' }))).rejects.toMatchObject({
      statusCode: 500, code: 'TAX_TABLES_OVERLAP',
      messageKey: { params: { jurisdiction: 'MX', taxType: 'isr', table: 'weekly', day, starts: '2091-01-01, 2091-07-01' } },
    });
    // Before the second one starts only one is in force, and it answers.
    expect((await new MexicoIsrCalculator().calculate(paid('2091-06-30', { pay_frequency: 'weekly' }))).tax_amount).toBe(100);
  });

  it('a table with no end date does not answer for the next year: nobody loaded 2092, so it is refused', async () => {
    await expect(new MexicoIsrCalculator().calculate(paid('2092-01-15'))).rejects.toThrow(/No ISR brackets found on 2092-01-15/);
  });

  it('the migrated catalogue has no two tables of one kind in force on the same day', async () => {
    const { rows } = await query(
      `SELECT a.jurisdiction, a.tax_type, a.pay_frequency, a.effective_from, b.effective_from AS other
         FROM tax_tables a
         JOIN tax_tables b ON (b.jurisdiction, b.tax_type, b.tax_year) = (a.jurisdiction, a.tax_type, a.tax_year)
          AND b.filing_status IS NOT DISTINCT FROM a.filing_status AND b.pay_frequency IS NOT DISTINCT FROM a.pay_frequency
          AND b.effective_from > a.effective_from AND (a.effective_to IS NULL OR a.effective_to >= b.effective_from)
        WHERE a.tax_year <> 2091`
    );
    expect(rows).toEqual([]);
  });
});
