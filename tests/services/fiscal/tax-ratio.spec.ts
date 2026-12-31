import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';

import { cutTaxRatio, TAX_RATIO_DECIMALS } from '../../../src/services/fiscal/tax-ratio.js';
import { factorDeActualizacion } from '../../../src/services/fiscal/inpc/factor.js';
import { updateDeduction } from '../../../src/services/fiscal/investment-deduction-schedule.js';
import { settleAssetSale } from '../../../src/services/fiscal/asset-sale-tax-schedule.js';
import { applyUpdateFactor } from '../../../src/services/fiscal/provisional-income-tax.js';
import { prorate } from '../../../src/services/fiscal/iva-workpaper.js';

// ============================================================
// MNE-001-1431 · FACTORS AND PROPORTIONS ARE CUT AT THE TEN-THOUSANDTH.
//
// CFF art. 17-A, last paragraph (última reforma DOF 09-04-2026): «Cuando de
// conformidad con las disposiciones fiscales se deban realizar operaciones
// aritméticas, con el fin de determinar factores o proporciones, las mismas
// deberán calcularse hasta el diezmilésimo.» The SAT applies it as a cut:
// rule 7.1 of the RMF 2026 prints 142.645 / 137.424 = 1.03799… as 1.0379.
//
// Every amount below was computed by hand from the cut ratio; the amount it
// multiplies is still rounded half up at the cent.
// ============================================================

/** The factor of two indices of the same base, the older one first. */
const factorOf = (older: string, newer: string): string =>
  factorDeActualizacion(
    { periodo: { anio: 2024, mes: 11 }, valor: older, base: '2018-Jul2=100' },
    { periodo: { anio: 2025, mes: 11 }, valor: newer, base: '2018-Jul2=100' }
  ).factor;

describe('cutTaxRatio', () => {
  it('stops at the fourth decimal and never goes up', () => {
    expect(TAX_RATIO_DECIMALS).toBe(4);
    const cases: [string, string][] = [
      ['1.0379919', '1.0379'],
      ['1.0466088', '1.0466'],
      ['0.6666666', '0.6666'],
      ['0.99996', '0.9999'],
      ['0.00009', '0.0000'],
      ['0.8', '0.8000'],
    ];
    for (const [quotient, cut] of cases) expect(cutTaxRatio(quotient, 1).toFixed(4), quotient).toBe(cut);
  });

  // The oracle divides integers, so nothing is rounded on the way: amounts at four decimals, as the papers state them.
  const oracle = (taxed: bigint, total: bigint): string => new Decimal(((taxed * 10000n) / total).toString()).dividedBy(10000).toFixed(4);
  const amount = (units: bigint): Decimal => new Decimal(units.toString()).dividedBy(10000);

  it('a quotient of 0.50009999999999999999666… is 0.5000, and 0.5001 only from the amount that reaches it', () => {
    const [taxed, total] = [15003000000002501n, 30000000000005001n];
    expect([-1n, 0n, 1n].map((step) => cutTaxRatio(amount(taxed + step), amount(total)).toFixed(4))).toEqual(['0.5000', '0.5000', '0.5001']);
    expect([-1n, 0n, 1n].map((step) => oracle(taxed + step, total))).toEqual(['0.5000', '0.5000', '0.5001']);
  });

  it('beside every boundary of the ten-thousandth, over totals of one to sixteen figures', () => {
    let seed = 1431n;
    const next = (n: bigint): bigint => { seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n); return (seed >> 3n) % n; };
    for (let run = 0; run < 2000; run++) {
      const total = next(10n ** (1n + next(16n))) + 1n;
      const boundary = (total * next(10001n)) / 10000n;
      for (const step of [-1n, 0n, 1n]) {
        const taxed = boundary + step;
        if (taxed < 0n) continue;
        expect(cutTaxRatio(amount(taxed), amount(total)).toFixed(4), `${taxed} / ${total}`).toBe(oracle(taxed, total));
      }
    }
  });
});

describe('the INPC factor (LISR arts. 6, 19, 31 and 57)', () => {
  it('a deduction updated from November 2024 to November 2025: 1.0379, as the SAT publishes it', () => {
    const factor = factorOf('137.424', '142.645');
    expect(factor).toBe('1.0379');
    expect(updateDeduction('1000000.00', factor)).toEqual({ applied: '1.0379', updated: '1037900.00' });
    // 43,750.00 × 1.0379 = 45,408.125, half up at the cent.
    expect(updateDeduction('43750.00', factor).updated).toBe('45408.13');
  });

  it('the sale of an investment: 500,000.00 pending is 518,950.00, and the gain 81,050.00', () => {
    const factor = factorOf('137.424', '142.645');
    expect(settleAssetSale({ originalInvestment: '1000000.00', deducted: '500000.00', factor, proceeds: '600000.00' }))
      .toEqual({ pending: '500000.00', updated: '518950.00', result: '81050.00' });
  });

  it('a pending loss: 126.478 / 121.022 is 1.0450827…, and 345,436.00 is 360,980.62', () => {
    const factor = factorOf('121.022', '126.478');
    expect(factor).toBe('1.0450');
    expect(applyUpdateFactor('345436.00', factor).toFixed(2)).toBe('360980.62');
  });

  it('a fifth decimal under 5 does not move, and below one the cut is shown and 1 is applied', () => {
    expect(factorOf('126.478', '132.373')).toBe('1.0466');
    const below = factorOf('130.5000', '130.0000');
    expect(below).toBe('0.9961');
    expect(updateDeduction('1500.00', below)).toEqual({ applied: '1.0000', updated: '1500.00' });
  });
});

describe('the INPC factor beside a boundary', () => {
  it('no digit is rounded before the cut', () => {
    // 1.00009999999999999999666…
    expect(factorOf('3000000000000.0001', '3000300000000.0001')).toBe('1.0000');
  });
});

describe('the VAT proportion (LIVA art. 5o. fr. V inc. c)', () => {
  const MAY = { desde: '2026-05-01', hasta: '2026-05-31' };
  const credited = (taxed: number, notTaxed: number, paid: string) =>
    prorate('monthly', MAY, { taxed: new Decimal(taxed), notTaxed: new Decimal(notTaxed) }, paid);

  it('800,000.00 taxed of 1,200,000.00 credits 0.6666 of 160,000.00: 106,656.00', () => {
    expect(credited(800000, 400000, '160000')).toMatchObject({ factor: '0.666600', creditable: '106656.0000' });
  });

  it('annual acts of 1,500,300,000,000.2501 over 3,000,000,000,000.5001 credit 80,000.00 of 160,000.00, not 80,016.00', () => {
    const acts = (step: string) => {
      const taxed = new Decimal('1500300000000.2501').plus(step);
      return { taxed, notTaxed: new Decimal('3000000000000.5001').minus(taxed) };
    };
    const at = (step: string) => prorate('annual', MAY, acts(step), '160000');
    expect(['-0.0001', '0', '0.0001'].map((s) => [at(s)?.factor, at(s)?.creditable]))
      .toEqual([['0.500000', '80000.0000'], ['0.500000', '80000.0000'], ['0.500100', '80016.0000']]);
  });

  it('800,000.00 taxed of 1,000,000.00 credits 0.8 of 8,000.00, as before', () => {
    expect(credited(800000, 200000, '8000')).toMatchObject({ factor: '0.800000', creditable: '6400.0000' });
  });
});
