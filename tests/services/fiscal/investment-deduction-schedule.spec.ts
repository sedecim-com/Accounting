import { describe, it, expect } from 'vitest';
import { monthsOwed, updateDeduction } from '../../../src/services/fiscal/investment-deduction-schedule.js';
import { ultimoMesDeLaPrimeraMitad } from '../../../src/services/fiscal/inpc/factor.js';
import { exigirPeriodo } from '../../../src/services/fiscal/inpc/periodo.js';

// MNE-001-917 · the two pure steps of the schedule, by hand (LISR art. 31).

describe('updateDeduction — the deduction times the factor, at the cent', () => {
  it('43,750.00 × 1.0500 = 45,937.50', () => {
    expect(updateDeduction('43750.00', '1.0500')).toEqual({ applied: '1.0500', updated: '45937.50' });
  });

  it('a factor below 1 is taken as 1, and half a cent goes up', () => {
    expect(updateDeduction('13500.00', '0.9933')).toEqual({ applied: '1.0000', updated: '13500.00' });
    // 100.10 × 1.0050 = 100.6005; 333.00 × 1.0015 = 333.4995; 1.00 × 1.0050 = 1.005
    expect(updateDeduction('100.10', '1.0050').updated).toBe('100.60');
    expect(updateDeduction('333.00', '1.0015').updated).toBe('333.50');
    expect(updateDeduction('1.00', '1.0050').updated).toBe('1.01');
  });
});

describe('monthsOwed — the months of the year the tax calendar owes', () => {
  const at = (month: string, idx: number | null, total: number | null) => ({ month, idx, total });
  const month = (year: number, number: number) => exigirPeriodo(`${year}-${String(number).padStart(2, '0')}`);

  it('January to December for an asset in use, from its first month in the year it starts', () => {
    expect(monthsOwed(2026, '2025-12-01', [at('2026-03', 3, 40)], false)).toEqual({ from: month(2026, 1), through: month(2026, 12) });
    expect(monthsOwed(2026, '2026-04-01', [], false)).toEqual({ from: month(2026, 4), through: month(2026, 12) });
  });

  it('through the month the schedule ends, whether or not it was run', () => {
    // Forty months from December 2022 end in March 2026: three months of use, and the half ends in January.
    const owed = monthsOwed(2026, '2022-12-01', [at('2026-02', 38, 40)], false);
    expect(owed).toEqual({ from: month(2026, 1), through: month(2026, 3) });
    expect(ultimoMesDeLaPrimeraMitad(owed!.from, owed!.through).mes).toEqual(month(2026, 1));
    expect(monthsOwed(2027, '2022-12-01', [at('2026-03', 39, 40)], false)).toBeNull();
  });

  it('nothing after the last row of an asset that left use, and nothing before it started', () => {
    expect(monthsOwed(2026, '2025-12-01', [at('2026-08', 8, 40)], true)).toEqual({ from: month(2026, 1), through: month(2026, 8) });
    expect(monthsOwed(2027, '2025-12-01', [at('2026-08', 8, 40)], true)).toBeNull();
    expect(monthsOwed(2026, '2025-12-01', [], true)).toBeNull();
  });

  it('a row with no calendar metadata leaves the end in December', () => {
    expect(monthsOwed(2026, '2025-01-01', [at('2026-02', null, null)], false)?.through).toEqual(month(2026, 12));
  });
});
